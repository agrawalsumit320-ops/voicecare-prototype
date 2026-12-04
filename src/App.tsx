import { useCallback, useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import {
  Activity, ArrowUpRight, AudioLines, BadgeCheck, ChevronDown, CircleHelp,
  Clock3, FileText, Mic, Paperclip, PhoneCall, Settings, ShieldCheck, Sparkles,
  Stethoscope, X
} from "lucide-react";

type VoiceState = "idle" | "listening" | "thinking" | "speaking";
type Provider = {
  provider_id: string;
  doctor_name: string;
  name: string;
  specialty: string;
  kind: string;
  address: string;
  distance_km?: number;
  consultation_fee_inr?: number;
  rating?: number;
  contact_phone?: string;
  website?: string;
  booking_url?: string;
};
type LogEntry = { time: string; type: string; payload: unknown };
type Emergency = {
  message: string;
  emergency_numbers: string[];
};
type TertiaryReferral = { specialty: string };
type SpeechRecognitionLike = {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((event: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onerror: (() => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
};

const API_BASE = import.meta.env.VITE_API_URL || "http://localhost:8000";
const API_WS = `${API_BASE.replace(/^http/, "ws").replace(/\/+$/, "")}/ws/voice`;

function detectTertiaryCare(text: string): string | null {
  if (/leuk[ae]mia|lymphoma|cancer|oncolog|tumou?r|chemotherap|\bchemo\b|bone marrow transplant|stem cell transplant|कैंसर|ल्यूकेमिया/i.test(text)) {
    return "Hemato-Oncology / Medical Oncology";
  }
  if (/neurosurg|brain (?:tumou?r|surgery)|brain cancer|neurolog|\bneuro\b|दिमाग|मस्तिष्क|दिमाग का ऑपरेशन|मस्तिष्क का ऑपरेशन/i.test(text)) {
    return "Neurosurgery / Neurology";
  }
  if (/cardiac surgery|cardiac (?:treatment|care|condition|disease|procedure)|heart surgery|heart (?:failure|valve)|bypass|heart transplant|cardiothoracic|complex heart|दिल की सर्जरी|दिल का ऑपरेशन|दिल की बीमारी|हृदय/i.test(text)) {
    return "Cardiology / Cardiothoracic Surgery";
  }
  if (/transplant|प्रत्यारोपण/i.test(text)) return "Transplant Medicine";
  if (/speciali[sz]ed treatment|super[- ]special|tertiary care|इलाज कहाँ|इलाज कहां|कहाँ इलाज|कहां इलाज|कितना खर्च|कितना खर्चा|ilaj kaha|ilaj kahaan|kitna kharcha|kitna kharch|treatment (?:where|cost)|where (?:to get|can i get) treatment/i.test(text)) {
    return "Relevant Super-Specialty (confirm with a clinician)";
  }
  return null;
}

function formatTime() {
  return new Intl.DateTimeFormat("en-IN", { hour: "2-digit", minute: "2-digit", hour12: true }).format(new Date());
}

function AssistantResponse({ text }: { text: string }) {
  const sections = text.split(/(?=^## )/m).filter(Boolean);
  if (sections.length < 2 && !text.startsWith("## ")) return <div className="assistant-response">{text}</div>;

  return (
    <div className="assistant-response">
      {sections.map((section, index) => {
        const [heading, ...lines] = section.trim().split("\n");
        return (
          <section className="assistant-section" key={`${heading}-${index}`}>
            <h3>{heading.replace(/^##\s*/, "")}</h3>
            <p>{lines.join(" ").trim()}</p>
          </section>
        );
      })}
    </div>
  );
}

function App() {
  const [voiceState, setVoiceState] = useState<VoiceState>("idle");
  const [connected, setConnected] = useState(false);
  const [micActive, setMicActive] = useState(false);
  const [mode, setMode] = useState<"text" | "live">("text");
  const [caption, setCaption] = useState("");
  const [userCaption, setUserCaption] = useState("");
  const [input, setInput] = useState("");
  const [city, setCity] = useState(import.meta.env.VITE_DEFAULT_CITY || "");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [voiceLanguage, setVoiceLanguage] = useState("hi-IN");
  const [micError, setMicError] = useState("");
  const [panelOpen, setPanelOpen] = useState(false);
  const [providers, setProviders] = useState<Provider[]>([]);
  const [providerMessage, setProviderMessage] = useState("");
  const [emergency, setEmergency] = useState<Emergency | null>(null);
  const [tertiaryReferral, setTertiaryReferral] = useState<TertiaryReferral | null>(null);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [latency, setLatency] = useState<number | null>(null);
  const [tokens, setTokens] = useState({ prompt: 0, response: 0 });
  const [triageFile, setTriageFile] = useState<File | null>(null);
  
const [costData, setCostData] = useState<any>(null);
  const [triageResult, setTriageResult] = useState<any>(null);

const socketRef = useRef<WebSocket | null>(null);

const audioContextRef = useRef<AudioContext | null>(null);

const workletRef = useRef<AudioWorkletNode | null>(null);

const streamRef = useRef<MediaStream | null>(null);

const sourceNodesRef = useRef<AudioBufferSourceNode[]>([]);
  const nextPlayTimeRef = useRef(0);
  const turnStartedRef = useRef(0);
  const voiceStateRef = useRef<VoiceState>("idle");
  const speechRecognitionRef = useRef<SpeechRecognitionLike | null>(null);

  const updateVoiceState = (next: VoiceState) => {
    voiceStateRef.current = next;
    setVoiceState(next);
  };

  const addLog = useCallback((type: string, payload: unknown) => {
    setLogs((current) => [{ time: formatTime(), type, payload }, ...current].slice(0, 40));
  }, []);

  const stopPlayback = useCallback(() => {
    sourceNodesRef.current.forEach((source) => {
      try { source.stop(); } catch { /* already stopped */ }
    });
    sourceNodesRef.current = [];
    if (audioContextRef.current) nextPlayTimeRef.current = audioContextRef.current.currentTime;
  }, []);

  const playPcm = useCallback((encoded: string) => {
    const context = audioContextRef.current;
    if (!context) return;
    const raw = atob(encoded);
    const pcm = new Int16Array(raw.length / 2);
    for (let i = 0; i < pcm.length; i += 1) {
      pcm[i] = raw.charCodeAt(i * 2) | (raw.charCodeAt(i * 2 + 1) << 8);
    }
    const buffer = context.createBuffer(1, pcm.length, 24000);
    const channel = buffer.getChannelData(0);
    for (let i = 0; i < pcm.length; i += 1) channel[i] = pcm[i] / 32768;
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    const startAt = Math.max(context.currentTime + 0.025, nextPlayTimeRef.current);
    nextPlayTimeRef.current = startAt + buffer.duration;
    sourceNodesRef.current.push(source);
    source.onended = () => {
      sourceNodesRef.current = sourceNodesRef.current.filter((item) => item !== source);
      if (sourceNodesRef.current.length === 0 && voiceStateRef.current === "speaking") {
        updateVoiceState(micActive ? "listening" : "idle");
      }
    };
    updateVoiceState("speaking");
    source.start(startAt);
  }, [micActive]);

  const handleEvent = useCallback((event: MessageEvent) => {
    let data: Record<string, any>;
    try { data = JSON.parse(event.data); } catch { return; }
    addLog(data.type || "event", data);
    switch (data.type) {
      case "mode":
        setMode(data.mode === "live" ? "live" : "text");
        break;
      case "user_transcript":
        setUserCaption(data.text || "");
        setCaption("");
        {
          const specialty = detectTertiaryCare(data.text || "");
          if (specialty) setProviders([]);
          setTertiaryReferral(specialty ? { specialty } : null);
        }
        updateVoiceState("thinking");
        break;
      case "assistant_transcript":
        setCaption((current) => current + (data.text || ""));
        break;
      case "assistant_text":
        setCaption(data.text || "");
        if (voiceStateRef.current === "thinking") updateVoiceState(micActive ? "listening" : "idle");
        break;
      case "audio":
        if (turnStartedRef.current) {
          setLatency(Math.round(performance.now() - turnStartedRef.current));
          turnStartedRef.current = 0;
        }
        playPcm(data.data);
        break;
      case "turn_complete":
        turnStartedRef.current = 0;
        if (!sourceNodesRef.current.length && voiceStateRef.current === "speaking") updateVoiceState(micActive ? "listening" : "idle");
        break;
      case "provider_results":
        setProviders(data.providers || []);
        setProviderMessage(data.message || "");
        break;
      case "tertiary_referral":
        setTertiaryReferral({ specialty: data.specialty });
        break;
      case "tool_call":
        if (data.name === "search_care_providers") {
          setProviders(data.result?.providers || []);
          setProviderMessage(data.result?.message || data.result?.error || "");
        }
        break;
      case "emergency":
        setProviders([]);
        setProviderMessage("");
        setTertiaryReferral(null);
        setEmergency(data as Emergency);
        break;
      case "triage_result":
  setTriageResult(data);
  break;

case "usage":
  setTokens({
    prompt: data.prompt_tokens || 0,
    response: data.response_tokens || 0
  });
  break;
      case "interrupted":
        updateVoiceState(micActive ? "listening" : "idle");
        break;
      case "error":
        setMicError(data.message || "The voice session encountered an error.");
        updateVoiceState("idle");
        break;
    }
  }, [addLog, micActive, playPcm]);

  const connect = useCallback(() => {
    if (socketRef.current?.readyState === WebSocket.OPEN) return socketRef.current;
    const socket = new WebSocket(API_WS);
    socketRef.current = socket;
    socket.onopen = () => {
      setConnected(true);
      setMicError("");
      addLog("connected", { endpoint: "/ws/voice" });
      socket.send(JSON.stringify({ type: "configure", city }));
    };
    socket.onmessage = handleEvent;
    socket.onerror = () => setMicError("Could not reach the voice service. Check that the backend is running.");
    socket.onclose = () => {
      setConnected(false);
      setMicActive(false);
      if (voiceStateRef.current !== "idle") updateVoiceState("idle");
    };
    return socket;
  }, [addLog, city, handleEvent]);

  const sendMessage = (text: string) => {
    const message = text.trim();
    if (!message) return;
    const specialty = detectTertiaryCare(message);
    if (specialty) {
      setProviders([]);
    }
    setTertiaryReferral(specialty ? { specialty } : null);
    setUserCaption(message);
    setCaption("");
    turnStartedRef.current = performance.now();
    updateVoiceState("thinking");
    const socket = socketRef.current;
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "text", text: message, city }));
    else {
      const fresh = connect();
      fresh.addEventListener("open", () => fresh.send(JSON.stringify({ type: "text", text: message, city })), { once: true });
    }
  };

  const startMicrophone = useCallback(async () => {
    setMicError("");
    try {
      const socket = connect();
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true }
      });
      streamRef.current = stream;
      const context = new AudioContext({ sampleRate: 16000 });
      audioContextRef.current = context;
      await context.audioWorklet.addModule("/pcm-worklet.js");
      const inputSource = context.createMediaStreamSource(stream);
      const worklet = new AudioWorkletNode(context, "pcm-capture");
      workletRef.current = worklet;
      worklet.port.onmessage = (message: MessageEvent<{ pcm: ArrayBuffer; rms: number }>) => {
        const pcm = new Uint8Array(message.data.pcm);
        if (message.data.rms > 0.055 && !turnStartedRef.current) {
          turnStartedRef.current = performance.now();
        }
        if (socket.readyState === WebSocket.OPEN) {
          let binary = "";
          for (let i = 0; i < pcm.length; i += 1) binary += String.fromCharCode(pcm[i]);
          socket.send(JSON.stringify({ type: "audio", data: btoa(binary) }));
        }
        if (message.data.rms > 0.055 && voiceStateRef.current === "speaking") {
          stopPlayback();
          socket.send(JSON.stringify({ type: "interrupt" }));
          updateVoiceState("listening");
        }
      };
      inputSource.connect(worklet);
      worklet.connect(context.destination);
      await context.resume();
      setMicActive(true);
      updateVoiceState("listening");
    } catch (error) {
      setMicError(error instanceof Error ? error.message : "Microphone access was not available.");
      setMicActive(false);
      updateVoiceState("idle");
    }
  }, [connect, stopPlayback]);

  const stopMicrophone = useCallback(() => {
    workletRef.current?.disconnect();
    workletRef.current = null;
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    audioContextRef.current?.close();
    audioContextRef.current = null;
    stopPlayback();
    socketRef.current?.close();
    socketRef.current = null;
    setMicActive(false);
    updateVoiceState("idle");
  }, [stopPlayback]);

  useEffect(() => () => {
    workletRef.current?.disconnect();
    streamRef.current?.getTracks().forEach((track) => track.stop());
    audioContextRef.current?.close();
    socketRef.current?.close();
  }, []);

  const sendText = (event: FormEvent) => {
    event.preventDefault();
    const text = input.trim();
    if (!text) return;
    setInput("");
    sendMessage(text);
  };

  const startSpeechRecognition = () => {
    const speechWindow = window as Window & {
      SpeechRecognition?: new () => SpeechRecognitionLike;
      webkitSpeechRecognition?: new () => SpeechRecognitionLike;
    };
    const Recognition = speechWindow.SpeechRecognition || speechWindow.webkitSpeechRecognition;
    if (!Recognition) {
      setMicError("Speech input is not supported in this browser. You can type your message instead.");
      return;
    }
    const recognition = new Recognition();
    recognition.lang = voiceLanguage;
    recognition.continuous = false;
    recognition.interimResults = false;
    recognition.onresult = (event) => {
      const spokenText = event.results[0]?.[0]?.transcript?.trim();
      if (spokenText) sendMessage(spokenText);
    };
    recognition.onerror = () => setMicError("Speech recognition could not hear you. Please try again or type your message.");
    recognition.onend = () => {
      speechRecognitionRef.current = null;
      setMicActive(false);
      if (voiceStateRef.current === "listening") updateVoiceState("idle");
    };
    try {
      speechRecognitionRef.current = recognition;
      recognition.start();
      setMicError("");
      setMicActive(true);
      updateVoiceState("listening");
    } catch {
      speechRecognitionRef.current = null;
      setMicError("Could not start speech recognition. Please try again or type your message.");
    }
  };

  const toggleMic = () => {
    if (speechRecognitionRef.current) {
      speechRecognitionRef.current.stop();
      return;
    }
    if (mode === "text") {
      startSpeechRecognition();
      return;
    }
    if (micActive) stopMicrophone();
    else void startMicrophone();
  };
const fetchCostEstimate = async () => {
  try {
    const response = await fetch(
      `${API_BASE}/api/cost-estimate`
    );

    const data = await response.json();

    setCostData(data);
  } catch (error) {
    console.error(error);
  }
};
  const saveSettings = () => {
    if (speechRecognitionRef.current) {
      speechRecognitionRef.current.stop();
      speechRecognitionRef.current = null;
    } else if (micActive) {
      stopMicrophone();
    }
    if (socketRef.current) {
      socketRef.current.close();
      socketRef.current = null;
      setConnected(false);
    }
    setSettingsOpen(false);
  };

  const stateLabel = voiceState === "listening" ? "I’m listening" : voiceState === "thinking" ? "One moment" : voiceState === "speaking" ? "HealNav AI is speaking" : "Tap to talk";
  const stateDescription = voiceState === "listening" ? "Go ahead, I’m here" : voiceState === "thinking" ? "Finding the right next step" : voiceState === "speaking" ? "You can interrupt me anytime" : "Talk naturally, in any language";
  return (
    <div className="app-shell">
      <header className="topbar flex items-center justify-between">
        <a className="brand" href="#" aria-label="HealNav AI home">
          <span className="brand-mark"><AudioLines size={17} strokeWidth={2.2} /></span>
          <span className="brand-name">HealNav AI<span>.</span></span>
        </a>
        <div className="topbar-center"><span className="status-dot" /> YOUR HEALTH, HEARD</div>
        <div className="topbar-actions">
          <span className="header-mode">{mode === "live" ? "LIVE GEMINI VOICE" : "TEXT + BROWSER SPEECH"}</span>
          <button className="settings-toggle" onClick={() => setSettingsOpen(true)} aria-label="Settings"><Settings size={17} /></button>
          <button className={`system-toggle ${panelOpen ? "active" : ""}`} onClick={() => setPanelOpen(true)}>
            <Activity size={15} /><span>System activity</span><ArrowUpRight size={14} />
          </button>
        </div>
      </header>

      <main className="main-layout">
        <section className="conversation">
          <div className="intro">
            <div className="eyebrow"><span className="tiny-sun">✳</span> A calmer way to find care</div>
            <h1>Tell me what’s<br /><em>on your mind.</em></h1>
            <p className="intro-copy">A real person’s warmth, with the right next step.<br className="desktop-break" /> Speak in Hindi, English, or whatever feels natural.</p>
          </div>

          <section className={`voice-stage state-${voiceState}`} aria-live="polite">
            <div className="orb-wrap">
              <span className="orb-ring ring-one" /><span className="orb-ring ring-two" />
              <button className="voice-orb" onClick={toggleMic} aria-label={micActive ? "Stop voice session" : "Start voice session"}>
                <span className="orb-core">
                  {micActive ? <AudioLines size={30} strokeWidth={1.7} /> : <Mic size={27} strokeWidth={1.8} />}
                </span>
              </button>
            </div>
            <div className="voice-state">{stateLabel}</div>
            <div className="voice-substate">{stateDescription}</div>
            <div className="voice-footer">
              <span className="live-pill"><span />{mode === "live" ? "LIVE GEMINI VOICE" : "TEXT + BROWSER SPEECH"}</span>
              <span className="secure-label"><ShieldCheck size={12} /> Private by design</span>
            </div>
          </section>

          {(userCaption || caption) && (
            <section className="captions" aria-live="polite">
              {userCaption && <div className="user-caption"><span>YOU</span>{userCaption}</div>}
              {caption && <div className="assistant-caption"><span>HealNav AI</span><AssistantResponse text={caption} /></div>}
            </section>
          )}

          {micError && <div className="inline-alert"><CircleHelp size={15} />{micError}</div>}
          {mode === "text" && !connected && <div className="connection-note"><ShieldCheck size={14} /> Text and browser speech are available. Configure the backend API key for live voice.</div>}

          <form className="message-composer" onSubmit={sendText}>
            <label className="attach-file" htmlFor="care-document" aria-label="Upload prescription or report" title="Upload prescription or report">
              <Paperclip size={16} />
            </label>
            <input id="care-document" className="file-input" type="file" accept="image/*,.pdf" onChange={(event) => setTriageFile(event.target.files?.[0] ?? null)} />
            <input aria-label="Type a message" value={input} onChange={(event) => setInput(event.target.value)} placeholder="Or type a message to get started…" />
            <button className="send-message" type="submit" disabled={!input.trim()} aria-label="Send message"><ArrowUpRight size={17} /></button>
          </form>

          <label className="mobile-location">Your city
            <input aria-label="Your city" value={city} onChange={(event) => setCity(event.target.value)} placeholder="Enter city..." />
          </label>

          <div className="quick-prompts">
            <button type="button" onClick={() => sendMessage("Find a doctor")}>Find a doctor <span>↗</span></button>
            <button
type="button"
onClick={fetchCostEstimate}
>
Cost Estimate <span>↗</span>
</button>
            <button type="button" onClick={() => sendMessage("Can you check my ABHA profile?")}>Check my ABHA <span>↗</span></button>
            <button type="button" onClick={() => sendMessage("I have chest pain")}>I need urgent help <span>↗</span></button>
          </div>
        </section>

        <aside className="side-rail">
          <div className="rail-heading"><span>YOUR CARE, MADE CLEAR</span><span className="rail-line" /></div>
          <div className="promise-card">
            <div className="promise-icon"><Stethoscope size={16} /></div>
            <div><h3>Care that starts<br />with listening.</h3><p>No forms. No endless scrolling.<br />Just a conversation.</p></div>
          </div>
          <div className="rail-item"><span className="rail-icon mint"><Stethoscope size={16} /></span><div><b>Ask about costs first</b><small>Confirm fees directly with providers</small></div></div>
          <div className="rail-item"><span className="rail-icon peach"><BadgeCheck size={16} /></span><div><b>Your consent comes first</b><small>Records require an approved ABDM connection</small></div></div>
          <div className="rail-item"><span className="rail-icon lilac"><PhoneCall size={16} /></span><div><b>Help when it matters</b><small>Emergency support, always visible</small></div></div>
          <label className="city-chip"><span className="city-pin" />Your city<input id="user-city-input" aria-label="Your city" value={city} onChange={(event) => setCity(event.target.value)} placeholder="Enter city..." /></label>
          <div className="trust-note"><ShieldCheck size={14} /><span>HealNav AI helps you navigate care. It doesn’t replace a doctor.</span></div>
        </aside>
      </main>

      <footer className="footer"><span>BUILT FOR BHARAT <span className="footer-star">✳</span> MADE WITH CARE</span><span>English <i>·</i> हिन्दी <i>·</i> Hinglish</span></footer>

      {(providers.length > 0 || providerMessage || emergency || tertiaryReferral || triageFile) && (
        <div className="action-stack" aria-live="polite">
          {emergency && <article className="action-card emergency-card">
            <div className="action-title"><span className="emergency-icon"><PhoneCall size={16} /></span><div><small>URGENT · PLEASE ACT NOW</small><h3>Get emergency help</h3></div><button onClick={() => setEmergency(null)} aria-label="Dismiss"><X size={15} /></button></div>
            <p>{emergency.message}</p>
            <div className="emergency-actions">{emergency.emergency_numbers.map((number) => <a key={number} href={`tel:${number}`}><PhoneCall size={14} /> Call {number}</a>)}</div>
            <p>Go to the nearest emergency department. Location and opening status are not provided by this service.</p>
          </article>}
          {tertiaryReferral && <article className="action-card tertiary-card">
            <div className="action-title"><span className="action-icon blue"><Stethoscope size={15} /></span><div><small>CLINICIAN-LED REFERRAL</small><h3>Discuss specialist care</h3></div><button onClick={() => setTertiaryReferral(null)} aria-label="Dismiss referral"><X size={15} /></button></div>
            <div className="triage-warning">This is not a diagnosis or referral. A licensed clinician should determine the appropriate service.</div>
            <p className="referral-specialty"><b>Service to ask about:</b> {tertiaryReferral.specialty}</p>
            <p className="referral-route">Ask the clinician for an appropriate facility and referral. Verify services, eligibility, costs, and appointment availability through official provider channels.</p>
          </article>}
          {(providers.length > 0 || providerMessage) && (   <article className="action-card providers-card">
            <div className="action-title"><span className="action-icon green"><Stethoscope size={15} /></span><div><small>CONFIGURED DIRECTORY{city ? ` · ${city.split(",")[0].toUpperCase()}` : ""}</small><h3> {(providers.length > 0 || providerMessage) && (   <article className="action-card providers-card"></h3></div><button onClick={() => { setProviders([]); setProviderMessage(""); }} aria-label="Dismiss"><X size={15} /></button></div>
            <div className="provider-list">{providers.slice(0, 3).map((provider) => <div className="provider-row" key={provider.provider_id}>
              <div className="provider-avatar">{provider.doctor_name.slice(0, 1)}</div><div className="provider-info"><b>{provider.doctor_name}</b><span>{provider.specialty}</span><small>{provider.name} · {provider.address}</small></div>
              {provider.consultation_fee_inr !== undefined && <div className="provider-price"><b>₹{provider.consultation_fee_inr}</b><small>provider-configured fee</small></div>}
              <div className="provider-contact">
                {provider.contact_phone && <a href={`tel:${provider.contact_phone}`}>Call provider</a>}
                {provider.booking_url && <a href={provider.booking_url} target="_blank" rel="noreferrer">Appointments</a>}
                {!provider.contact_phone && !provider.booking_url && provider.website && <a href={provider.website} target="_blank" rel="noreferrer">Provider website</a>}
              </div>
            </div>)}</div>
            {providerMessage && <p className="directory-message">{providerMessage}</p>}
            <div className="card-foot"><ShieldCheck size={13} /> Listings are configured by the service operator. Verify details and availability directly.</div>
          </article>}
          {triageResult && (
  <article className="action-card">
    <div className="action-title">
      <div>
        <small>AI TRIAGE</small>
        <h3>Recommended Care Journey</h3>
      </div>
    </div>

    <p>
      Department:
      <b> {triageResult.department}</b>
    </p>

    <p>
      Urgency:
      <b> {triageResult.urgency}</b>
    </p>

    <p>
      Next Step:
      <b> {triageResult.next_step}</b>
    </p>
  </article>
)}
          {costData && (
  <article className="action-card">
    <div className="action-title">
      <div>
        <small>COST ESTIMATION</small>
        <h3>Estimated Treatment Cost</h3>
      </div>
    </div>

    <p>Consultation: ₹{costData.consultation}</p>
    <p>Tests: ₹{costData.tests}</p>
    <p>Travel: ₹{costData.travel}</p>

    <hr />

    <h3>Total Cost: ₹{costData.total}</h3>
  </article>
)}
          {triageFile && <article className="action-card triage-card">
            <div className="action-title"><span className="action-icon blue"><FileText size={15} /></span><div><small>DOCUMENT</small><h3>File selected</h3></div><button onClick={() => setTriageFile(null)} aria-label="Dismiss document"><X size={15} /></button></div>
            <div className="triage-warning">This file is not analyzed, uploaded, or stored by the service.</div>
            <div className="triage-document"><FileText size={16} /><span>{triageFile.name}</span></div>
            <p>Review health documents with a licensed clinician. Do not upload sensitive records through this interface.</p>
          </article>}
        </div>
      )}

      {settingsOpen && <div className="modal-backdrop" onClick={() => setSettingsOpen(false)}>
        <section className="confirmation-modal settings-modal" role="dialog" aria-modal="true" aria-labelledby="settings-title" onClick={(event) => event.stopPropagation()}>
          <button className="modal-close" onClick={() => setSettingsOpen(false)} aria-label="Close settings"><X size={17} /></button>
          <span className="modal-icon"><Settings size={18} /></span>
          <h2 id="settings-title">Speech settings</h2>
          <p>Live voice is enabled by the service operator. API credentials are never entered in this browser.</p>
          <form onSubmit={(event) => { event.preventDefault(); saveSettings(); }}>
            <label className="modal-field">Speech input language
              <select value={voiceLanguage} onChange={(event) => setVoiceLanguage(event.target.value)}>
                <option value="hi-IN">Hindi (India)</option>
                <option value="en-IN">English (India)</option>
              </select>
            </label>
            <div className="modal-actions"><button type="button" className="modal-secondary" onClick={() => setSettingsOpen(false)}>Cancel</button><button type="submit" className="modal-primary">Save settings</button></div>
          </form>
        </section>
      </div>}

      {panelOpen && <div className="panel-backdrop" onClick={() => setPanelOpen(false)}>
        <aside className="system-panel" onClick={(event) => event.stopPropagation()}>
          <div className="panel-header"><div><span className="panel-eyebrow"><Activity size={13} /> SESSION STATUS</span><h2>System activity</h2></div><button className="close-panel" onClick={() => setPanelOpen(false)} aria-label="Close panel"><X size={18} /></button></div>
          <div className="panel-mode"><span className={`mode-dot ${mode}`} />{mode === "live" ? "Gemini Live connected" : "Text and browser speech"}<span className="panel-model">{mode === "live" ? "LIVE AUDIO" : "TEXT INPUT"}</span></div>
          <div className="metrics-grid">
            <div className="metric"><span><Clock3 size={13} /> FIRST AUDIO</span><b>{latency ? `${latency} ms` : "—"}</b><small>round-trip, observed</small></div>
            <div className="metric"><span><AudioLines size={13} /> AUDIO</span><b>16k <i>→</i> 24k</b><small>PCM input / output</small></div>
            <div className="metric"><span><Activity size={13} /> PROMPT TOKENS</span><b>{tokens.prompt.toLocaleString("en-IN")}</b><small>current session</small></div>
            <div className="metric"><span><Sparkles size={13} /> RESPONSE TOKENS</span><b>{tokens.response.toLocaleString("en-IN")}</b><small>current session</small></div>
          </div>
          <div className="panel-section-heading"><span>TOOL CALLS & EVENTS</span><span>{logs.length} RECENT</span></div>
          <div className="logs-list">{logs.length === 0 ? <div className="empty-logs"><Activity size={20} /><span>Start a conversation to see live events.</span></div> : logs.map((entry, index) => <details className="log-item" key={`${entry.time}-${index}`} open={index === 0 && entry.type === "tool_call"}>
            <summary><span className={`log-mark ${entry.type === "tool_call" ? "tool" : ""}`} /><span className="log-type">{entry.type.replace(/_/g, " ")}</span><time>{entry.time}</time><ChevronDown size={13} /></summary>
            <pre>{JSON.stringify(entry.payload, null, 2)}</pre>
          </details>)}</div>
          <div className="panel-safety"><ShieldCheck size={15} /><p><b>Clinical safety</b><br />Responses are not a diagnosis. Directory details must be verified with providers.</p></div>
          <div className="panel-disclaimer">Health records and appointment availability are not connected.</div>
        </aside>
      </div>}
    </div>
  );
}

export default App;
