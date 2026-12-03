import { useCallback, useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import {
  Activity, ArrowUpRight, AudioLines, BadgeCheck, CalendarDays, Check,
  ChevronDown, CircleHelp, Clock3, FileText, IndianRupee, Mic, Paperclip,
  PhoneCall, Settings, ShieldCheck, Sparkles, Stethoscope, X
} from "lucide-react";

type VoiceState = "idle" | "listening" | "thinking" | "speaking";
type Provider = {
  provider_id: string;
  doctor_name: string;
  name: string;
  specialty: string;
  kind: string;
  address: string;
  distance_km: number;
  consultation_fee_inr: number;
  rating: number;
  next_slots: string[];
};
type LogEntry = { time: string; type: string; payload: unknown };
type Emergency = {
  message: string;
  emergency_numbers: string[];
  nearest_ward: { name: string; address: string };
};
type TertiaryReferral = { specialty: string; city: string };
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

const API_BASE = import.meta.env.VITE_API_URL || "https://healnav-ai.onrender.com";
const API_WS = `${API_BASE.replace(/^http/, "ws").replace(/\/+$/, "")}/ws/voice`;
const initialGeminiKey = localStorage.getItem("healnav-gemini-api-key") || import.meta.env.VITE_GEMINI_API_KEY || "";

function getJourneyCosts(consultationFee: number, distanceKm: number) {
  const travelFare = Math.max(60, Math.round((45 + distanceKm * 25) / 10) * 10);
  const labTests = 600;
  const medicines = 300;
  return {
    consultation: consultationFee,
    labTests,
    medicines,
    travelFare,
    total: consultationFee + labTests + medicines + travelFare
  };
}

function isCareJourneyRequest(text: string) {
  return /\b(doctor|clinic|specialist|find care|find a doctor|search for|pain|ache|fever|cough|cold|sore throat|rash|dizz(?:y|iness)|nausea|vomit|vomiting|injury|symptom|sick|unwell|breathing|headache|diarrh(?:ea|oea)|ulti|khanshi|khansi|bukhar)\b|डॉक्टर|अस्पताल|इलाज|उपचार|उल्टी|खांसी|बुखार/i.test(text);
}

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
  const [mode, setMode] = useState<"demo" | "live">("demo");
  const [caption, setCaption] = useState("");
  const [userCaption, setUserCaption] = useState("");
  const [input, setInput] = useState("");
  const [city, setCity] = useState("Bahraich, Uttar Pradesh");
  const [geminiKey, setGeminiKey] = useState(initialGeminiKey);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [voiceLanguage, setVoiceLanguage] = useState("hi-IN");
  const [micError, setMicError] = useState("");
  const [panelOpen, setPanelOpen] = useState(false);
  const [providers, setProviders] = useState<Provider[]>([]);
  const [abha, setAbha] = useState<Record<string, unknown> | null>(null);
  const [booking, setBooking] = useState<Record<string, unknown> | null>(null);
  const [emergency, setEmergency] = useState<Emergency | null>(null);
  const [tertiaryReferral, setTertiaryReferral] = useState<TertiaryReferral | null>(null);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [latency, setLatency] = useState<number | null>(null);
  const [tokens, setTokens] = useState({ prompt: 0, response: 0 });
  const [sessionCost, setSessionCost] = useState(4.5);
  const [bookingFee, setBookingFee] = useState(79);
  const [cac, setCac] = useState(45);
  const [demoHint, setDemoHint] = useState(false);
  const [bookingRequest, setBookingRequest] = useState<Provider | null>(null);
  const [bookedProvider, setBookedProvider] = useState<Provider | null>(null);
  const [readbackComplete, setReadbackComplete] = useState(false);
  const [journeyVisible, setJourneyVisible] = useState(false);
  const [triageFile, setTriageFile] = useState<File | null>(null);
  const [abhaConsent, setAbhaConsent] = useState(false);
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
        setMode(data.mode === "live" ? "live" : "demo");
        setDemoHint(data.mode !== "live");
        break;
      case "user_transcript":
        setUserCaption(data.text || "");
        setCaption("");
        {
          const specialty = detectTertiaryCare(data.text || "");
          if (specialty) setProviders([]);
          if (isCareJourneyRequest(data.text || "") && !specialty) setJourneyVisible(true);
          setTertiaryReferral(specialty ? { specialty, city } : null);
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
        if (data.providers?.length) setJourneyVisible(true);
        break;
      case "tertiary_referral":
        setTertiaryReferral({ specialty: data.specialty, city: data.city || city });
        setJourneyVisible(false);
        break;
      case "tool_call":
        if (data.name === "verify_abha_id") {
          setAbha(data.result || null);
          setAbhaConsent(false);
        }
        if (data.name === "search_care_providers") {
          setProviders(data.result?.providers || []);
          if (data.result?.providers?.length) setJourneyVisible(true);
        }
        break;
      case "booking_receipt":
        setBooking(data.booking || null);
        break;
      case "emergency":
        setProviders([]);
        setTertiaryReferral(null);
        setAbha(null);
        setBooking(null);
        setEmergency(data as Emergency);
        setJourneyVisible(true);
        break;
      case "usage":
        setTokens({ prompt: data.prompt_tokens || 0, response: data.response_tokens || 0 });
        break;
      case "interrupted":
        updateVoiceState(micActive ? "listening" : "idle");
        break;
      case "error":
        setMicError(data.message || "The voice session encountered an error.");
        updateVoiceState("idle");
        break;
    }
  }, [addLog, city, micActive, playPcm]);

  const connect = useCallback(() => {
    if (socketRef.current?.readyState === WebSocket.OPEN) return socketRef.current;
    const socket = new WebSocket(API_WS);
    socketRef.current = socket;
    socket.onopen = () => {
      setConnected(true);
      setMicError("");
      addLog("connected", { endpoint: "/ws/voice" });
      socket.send(JSON.stringify({ type: "configure", api_key: geminiKey, city }));
    };
    socket.onmessage = handleEvent;
    socket.onerror = () => setMicError("Could not reach the voice service. Check that the backend is running.");
    socket.onclose = () => {
      setConnected(false);
      setMicActive(false);
      if (voiceStateRef.current !== "idle") updateVoiceState("idle");
    };
    return socket;
  }, [addLog, city, geminiKey, handleEvent]);

  const sendMessage = (text: string) => {
    const message = text.trim();
    if (!message) return;
    const specialty = detectTertiaryCare(message);
    if (isCareJourneyRequest(message) && !specialty) setJourneyVisible(true);
    if (specialty) {
      setProviders([]);
      setJourneyVisible(false);
    }
    setTertiaryReferral(specialty ? { specialty, city } : null);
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

  useEffect(() => {
    if (!bookingRequest) return;
    if (!("speechSynthesis" in window) || typeof SpeechSynthesisUtterance === "undefined") {
      setReadbackComplete(true);
      return;
    }
    const costs = getJourneyCosts(bookingRequest.consultation_fee_inr, bookingRequest.distance_km);
    const readBack = new SpeechSynthesisUtterance(
      `Confirming consultation at ${bookingRequest.name} with ${bookingRequest.doctor_name} in ${city}. Estimated total journey cost is ₹${costs.total}. Shall I confirm?`
    );
    readBack.lang = voiceLanguage;
    readBack.onend = () => setReadbackComplete(true);
    readBack.onerror = () => setReadbackComplete(true);
    window.speechSynthesis.cancel();
    try { window.speechSynthesis.speak(readBack); } catch { setReadbackComplete(true); }
    return () => window.speechSynthesis.cancel();
  }, [bookingRequest, city, voiceLanguage]);

  const requestJourneyBooking = (provider: Provider) => {
    setReadbackComplete(false);
    setBookingRequest(provider);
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
    if (mode === "demo") {
      startSpeechRecognition();
      return;
    }
    if (micActive) stopMicrophone();
    else void startMicrophone();
  };

  const saveSettings = () => {
    if (geminiKey.trim()) localStorage.setItem("healnav-gemini-api-key", geminiKey.trim());
    else localStorage.removeItem("healnav-gemini-api-key");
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
    setMode("demo");
    setSettingsOpen(false);
  };

  const stateLabel = voiceState === "listening" ? "I’m listening" : voiceState === "thinking" ? "One moment" : voiceState === "speaking" ? "HealNav AI is speaking" : "Tap to talk";
  const stateDescription = voiceState === "listening" ? "Go ahead, I’m here" : voiceState === "thinking" ? "Finding the right next step" : voiceState === "speaking" ? "You can interrupt me anytime" : "Talk naturally, in any language";
  const netPerBooking = bookingFee - sessionCost - cac;
  const journeyCosts = getJourneyCosts(providers[0]?.consultation_fee_inr ?? 350, providers[0]?.distance_km ?? 2);

  return (
    <div className="app-shell">
      <header className="topbar flex items-center justify-between">
        <a className="brand" href="#" aria-label="HealNav AI home">
          <span className="brand-mark"><AudioLines size={17} strokeWidth={2.2} /></span>
          <span className="brand-name">HealNav AI<span>.</span></span>
        </a>
        <div className="topbar-center"><span className="status-dot" /> YOUR HEALTH, HEARD</div>
        <div className="topbar-actions">
          <span className="header-mode">{mode === "live" ? "LIVE GEMINI AGENT" : "DEMO MODE"}</span>
          <button className="settings-toggle" onClick={() => setSettingsOpen(true)} aria-label="Settings"><Settings size={17} /></button>
          <button className={`system-toggle ${panelOpen ? "active" : ""}`} onClick={() => setPanelOpen(true)}>
            <Activity size={15} /><span>System & economics</span><ArrowUpRight size={14} />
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
              <span className="live-pill"><span />{mode === "live" ? "LIVE GEMINI AGENT" : "DEMO MODE"}</span>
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
          {demoHint && !connected && <div className="demo-note"><Sparkles size={14} /> Demo mode is ready. Add a Gemini API key in settings to enable live voice.</div>}

          <form className="text-demo" onSubmit={sendText}>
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
          <div className="rail-item"><span className="rail-icon mint"><IndianRupee size={16} /></span><div><b>Know the cost upfront</b><small>Transparent local pricing</small></div></div>
          <div className="rail-item"><span className="rail-icon peach"><BadgeCheck size={16} /></span><div><b>Your consent comes first</b><small>ABHA records stay in your hands</small></div></div>
          <div className="rail-item"><span className="rail-icon lilac"><PhoneCall size={16} /></span><div><b>Help when it matters</b><small>Emergency support, always visible</small></div></div>
          <label className="city-chip"><span className="city-pin" />Your city<input id="user-city-input" aria-label="Your city" value={city} onChange={(event) => setCity(event.target.value)} placeholder="Enter city..." /></label>
          <div className="trust-note"><ShieldCheck size={14} /><span>HealNav AI helps you navigate care. It doesn’t replace a doctor.</span></div>
        </aside>
      </main>

      <footer className="footer"><span>BUILT FOR BHARAT <span className="footer-star">✳</span> MADE WITH CARE</span><span>English <i>·</i> हिन्दी <i>·</i> Hinglish</span></footer>

      {(providers.length > 0 || abha || booking || emergency || tertiaryReferral || journeyVisible || triageFile) && (
        <div className="action-stack" aria-live="polite">
          {emergency && <article className="action-card emergency-card">
            <div className="action-title"><span className="emergency-icon"><PhoneCall size={16} /></span><div><small>URGENT · PLEASE ACT NOW</small><h3>Get emergency help</h3></div><button onClick={() => setEmergency(null)} aria-label="Dismiss"><X size={15} /></button></div>
            <p>{emergency.message}</p>
            <div className="emergency-actions">{emergency.emergency_numbers.map((number) => <a key={number} href={`tel:${number}`}><PhoneCall size={14} /> Call {number}</a>)}</div>
            <div className="ward"><b>Suggested emergency destination · demo estimate</b><span>{emergency.nearest_ward.name}</span><small>{emergency.nearest_ward.address}</small><small>Verify the nearest open emergency ward locally.</small></div>
          </article>}
          {tertiaryReferral && <article className="action-card tertiary-card">
            <div className="action-title"><span className="action-icon blue"><Stethoscope size={15} /></span><div><small>ILLUSTRATIVE TIER-3 → TIER-1 NAVIGATION</small><h3>Specialized care referral</h3></div><button onClick={() => setTertiaryReferral(null)} aria-label="Dismiss referral"><X size={15} /></button></div>
            <div className="triage-warning">Educational triage &amp; care navigation only, not a medical diagnosis.</div>
            <p className="referral-specialty"><b>Suggested department:</b> {tertiaryReferral.specialty}</p>
            <h4>Example specialist centers · Lucknow (nearest hub depends on origin)</h4>
            <div className="referral-centers">
              {[
                ["KGMU", tertiaryReferral.specialty],
                ["SGPGI", tertiaryReferral.specialty],
                ["Medanta, Lucknow", tertiaryReferral.specialty]
              ].map(([center, specialty]) => <div className="referral-center" key={center}>
                <b>{center}</b><span>{specialty}</span><small>Doctor/appointment availability: confirm directly with the hospital.</small>
              </div>)}
            </div>
            <p className="referral-route"><b>Door-to-door route:</b> local ride to station → train/cab to Lucknow → local transfer to the center. {tertiaryReferral.city.toLowerCase().includes("bahraich") ? "Bahraich–Lucknow is about 3.5 hours (illustrative only)." : "Check current route and travel times; this is an example route only."} For a stay, compare a patient-attendant dharamshala or budget guesthouse/hotel near the hospital; verify availability and rates.</p>
            <h4>Upfront planning range · ₹ (not a quote)</h4>
            <ul className="referral-costs">
              <li><span>Initial diagnostic workup</span><b>₹5,000–₹25,000</b></li>
              <li><span>Specialist consultation</span><b>₹500–₹2,000</b></li>
              <li><span>One treatment cycle*</span><b>₹30,000–₹3,00,000</b></li>
              <li><span>Inter-city + local travel</span><b>₹500–₹4,000</b></li>
              <li><span>Local stay (per night)</span><b>₹1,000–₹5,000</b></li>
              <li className="referral-total"><span>Illustrative initial total</span><b>₹37,000–₹3,36,000</b></li>
            </ul>
            <p className="referral-scheme"><b>PM-JAY / government schemes:</b> Check eligibility and covered packages with the official PM-JAY helpline/portal and the hospital’s Ayushman helpdesk before admission. Coverage depends on eligibility, hospital empanelment, and treatment package.</p>
            <div className="card-foot"><ShieldCheck size={13} /> Prototype estimates and example centers only; verify department, route, stay, availability and all costs directly. *Actual treatment and cost depend on clinician assessment and regimen.</div>
          </article>}
          {providers.length > 0 && <article className="action-card providers-card">
            <div className="action-title"><span className="action-icon green"><Stethoscope size={15} /></span><div><small>MOCK LOCAL OPTIONS · {city.split(",")[0].toUpperCase()}</small><h3>Nearby care options</h3></div><button onClick={() => { setProviders([]); setJourneyVisible(false); }} aria-label="Dismiss"><X size={15} /></button></div>
            <div className="provider-list">{providers.slice(0, 3).map((provider) => <div className="provider-row" key={provider.provider_id}>
              <div className="provider-avatar">{provider.doctor_name.slice(0, 1)}</div><div className="provider-info"><b>{provider.doctor_name}</b><span>{provider.specialty}</span><small>{provider.name} · {provider.address}</small></div><div className="provider-price"><b>₹{provider.consultation_fee_inr}</b><small>consult · {provider.distance_km} km</small></div>
              <button className="book-provider" onClick={() => requestJourneyBooking(provider)}>Book Consultation / Plan Journey</button>
            </div>)}</div>
            <div className="card-foot"><ShieldCheck size={13} /> Demo listings and estimates · verify details directly with the provider</div>
          </article>}
          {journeyVisible && <article className="action-card journey-card">
            <div className="action-title"><span className="action-icon green"><IndianRupee size={15} /></span><div><small>ILLUSTRATIVE ESTIMATES · {city.split(",")[0].toUpperCase()}</small><h3>Your Guided Care Plan</h3></div></div>
            <ol className="journey-timeline">
              <li><span>1</span><div><b>Cab / transit</b><small>To nearby care in {city}</small></div><strong>₹{journeyCosts.travelFare}</strong></li>
              <li><span>2</span><div><b>Doctor consultation</b><small>{providers[0]?.doctor_name ?? "Nearby clinician"} · estimate</small></div><strong>₹{journeyCosts.consultation}</strong></li>
              <li><span>3</span><div><b>Nearby partner lab test</b><small>Illustrative local estimate</small></div><strong>₹{journeyCosts.labTests}</strong></li>
              <li><span>4</span><div><b>Pharmacy pickup</b><small>Medicine allowance · estimate</small></div><strong>₹{journeyCosts.medicines}</strong></li>
            </ol>
            <div className="journey-total"><span>Total estimated journey cost</span><b>₹{journeyCosts.total}</b></div>
            <div className="savings-badge">Cheaper partner lab nearby: Save ₹250</div>
            {providers[0] && <button className="book-provider journey-book" onClick={() => requestJourneyBooking(providers[0])}>Book Consultation / Plan Journey</button>}
            <div className="card-foot"><ShieldCheck size={13} /> Prototype estimates only; providers, partner labs, pharmacies and prices are not verified.</div>
          </article>}
          {triageFile && <article className="action-card triage-card">
            <div className="action-title"><span className="action-icon blue"><FileText size={15} /></span><div><small>AI TRIAGE SUMMARY · DEMO</small><h3>Document received</h3></div><button onClick={() => setTriageFile(null)} aria-label="Dismiss triage summary"><X size={15} /></button></div>
            <div className="triage-warning">Educational triage only, not a formal diagnosis.</div>
            <div className="triage-document"><FileText size={16} /><span>{triageFile.name}</span></div>
            <p>This prototype has not analyzed the document. Review the report with a licensed clinician, who can explain its findings and next steps.</p>
            <div className="card-foot"><ShieldCheck size={13} /> Your selected file stays in this browser and is not uploaded.</div>
          </article>}
          {abha && <article className="action-card abha-card">
            <div className="action-title"><span className="action-icon blue"><ShieldCheck size={15} /></span><div><small>ABDM SANDBOX · VERIFIED</small><h3>ABHA profile found</h3></div><button onClick={() => setAbha(null)} aria-label="Dismiss"><X size={15} /></button></div>
            <div className="abha-detail"><span>ABHA ID</span><b>{String(abha.abha_id)}</b><span className="consent-badge"><ShieldCheck size={12} /> Consent required for sharing</span></div>
            {!abhaConsent ? <button className="consent-button" onClick={() => setAbhaConsent(true)}>Grant Consent</button> : <div className="health-records">
              <b>Shared mock records</b>
              <div><span>CBC Blood Report</span><small>12 Nov 2026 · Diagnostic report</small></div>
              <div><span>General Consultation Summary</span><small>04 Oct 2026 · Visit summary</small></div>
              <small>Demo records only — no real health information was accessed.</small>
            </div>}
          </article>}
          {booking && <article className="action-card booking-card">
            <div className="booking-success"><span><Check size={19} /></span><div><small>DEMO BOOKING CONFIRMED</small><h3>You’re all set.</h3></div></div>
            <div className="receipt-row"><CalendarDays size={15} /><span>{String(booking.slot_time)}</span><b>₹{String(booking.estimated_cost_inr)}</b></div>
            <div className="receipt-provider">{String(booking.provider)}</div><div className="booking-ref">REF {String(booking.booking_id)} · Sandbox only</div>
            <button className="dismiss-receipt" onClick={() => setBooking(null)}>Done <Check size={14} /></button>
          </article>}
        </div>
      )}

      {settingsOpen && <div className="modal-backdrop" onClick={() => setSettingsOpen(false)}>
        <section className="confirmation-modal settings-modal" role="dialog" aria-modal="true" aria-labelledby="settings-title" onClick={(event) => event.stopPropagation()}>
          <button className="modal-close" onClick={() => setSettingsOpen(false)} aria-label="Close settings"><X size={17} /></button>
          <span className="modal-icon"><Settings size={18} /></span>
          <h2 id="settings-title">Voice & API settings</h2>
          <p>Use a Gemini API key for live conversations. The key is saved in this browser and sent only to your configured voice backend.</p>
          <form onSubmit={(event) => { event.preventDefault(); saveSettings(); }}>
            <label className="modal-field">Gemini API key
              <input type="password" autoComplete="off" value={geminiKey} onChange={(event) => setGeminiKey(event.target.value)} placeholder="Paste your Gemini API key" />
            </label>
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

      {bookingRequest && <div className="modal-backdrop" onClick={() => setBookingRequest(null)}>
        <section className="confirmation-modal" role="dialog" aria-modal="true" aria-labelledby="booking-title" onClick={(event) => event.stopPropagation()}>
          <button className="modal-close" onClick={() => setBookingRequest(null)} aria-label="Close booking confirmation"><X size={17} /></button>
          <span className="modal-icon"><CalendarDays size={18} /></span>
          <h2 id="booking-title">Confirm appointment details</h2>
          <p>Review this demo listing before continuing. This does not contact the clinic or create a real appointment.</p>
          <div className="modal-provider"><b>{bookingRequest.doctor_name}</b><span>{bookingRequest.specialty} · {bookingRequest.name}</span><span>{bookingRequest.address}</span><strong>Estimated total journey cost: ₹{getJourneyCosts(bookingRequest.consultation_fee_inr, bookingRequest.distance_km).total}</strong></div>
          <div className="modal-actions"><button className="modal-secondary" onClick={() => setBookingRequest(null)}>Cancel</button><button className="modal-primary" disabled={!readbackComplete} onClick={() => { setBookedProvider(bookingRequest); setBookingRequest(null); }}>Confirm Booking</button></div>
        </section>
      </div>}

      {bookedProvider && <div className="modal-backdrop" onClick={() => setBookedProvider(null)}>
        <section className="confirmation-modal" role="dialog" aria-modal="true" aria-labelledby="request-confirmed-title" onClick={(event) => event.stopPropagation()}>
          <button className="modal-close" onClick={() => setBookedProvider(null)} aria-label="Close confirmation"><X size={17} /></button>
          <span className="modal-icon success"><Check size={18} /></span>
          <h2 id="request-confirmed-title">Demo request noted</h2>
          <p>Your appointment request for {bookedProvider.doctor_name} is only a prototype confirmation. Contact the clinic directly to arrange a visit.</p>
          <button className="modal-primary modal-done" onClick={() => setBookedProvider(null)}>Done</button>
        </section>
      </div>}

      {panelOpen && <div className="panel-backdrop" onClick={() => setPanelOpen(false)}>
        <aside className="system-panel" onClick={(event) => event.stopPropagation()}>
          <div className="panel-header"><div><span className="panel-eyebrow"><Activity size={13} /> LIVE TRANSPARENCY</span><h2>System & economics</h2></div><button className="close-panel" onClick={() => setPanelOpen(false)} aria-label="Close panel"><X size={18} /></button></div>
          <div className="panel-mode"><span className={`mode-dot ${mode}`} />{mode === "live" ? "Gemini Live connected" : "Sandbox demo"}<span className="panel-model">{mode === "live" ? "NATIVE AUDIO" : "MOCK DATA"}</span></div>
          <div className="metrics-grid">
            <div className="metric"><span><Clock3 size={13} /> FIRST AUDIO</span><b>{latency ? `${latency} ms` : "—"}</b><small>round-trip, observed</small></div>
            <div className="metric"><span><AudioLines size={13} /> AUDIO</span><b>16k <i>→</i> 24k</b><small>PCM input / output</small></div>
            <div className="metric"><span><Activity size={13} /> PROMPT TOKENS</span><b>{tokens.prompt.toLocaleString("en-IN")}</b><small>current session</small></div>
            <div className="metric"><span><Sparkles size={13} /> RESPONSE TOKENS</span><b>{tokens.response.toLocaleString("en-IN")}</b><small>current session</small></div>
          </div>
          <div className="panel-section-heading"><span>UNIT ECONOMICS</span><span>ILLUSTRATIVE · INR</span></div>
          <div className="economics-card">
            <div className="econ-row"><span>Estimated AI cost / triage</span><label>₹ <input type="number" min="0" step="0.5" value={sessionCost} onChange={(event) => setSessionCost(Number(event.target.value))} /></label></div>
            <div className="econ-row"><span>Booking fee / conversion</span><label>₹ <input type="number" min="0" step="1" value={bookingFee} onChange={(event) => setBookingFee(Number(event.target.value))} /></label></div>
            <div className="econ-row"><span>Acquisition cost / user</span><label>₹ <input type="number" min="0" step="1" value={cac} onChange={(event) => setCac(Number(event.target.value))} /></label></div>
            <div className={`econ-net ${netPerBooking >= 0 ? "" : "negative"}`}><span>Contribution / completed booking</span><b>₹{netPerBooking.toFixed(2)}</b></div>
            <small className="econ-disclaimer">Illustrative assumptions only; excludes operations, taxes, and provider settlement.</small>
          </div>
          <div className="panel-section-heading"><span>TOOL CALLS & EVENTS</span><span>{logs.length} RECENT</span></div>
          <div className="logs-list">{logs.length === 0 ? <div className="empty-logs"><Activity size={20} /><span>Start a conversation to see live events.</span></div> : logs.map((entry, index) => <details className="log-item" key={`${entry.time}-${index}`} open={index === 0 && entry.type === "tool_call"}>
            <summary><span className={`log-mark ${entry.type === "tool_call" ? "tool" : ""}`} /><span className="log-type">{entry.type.replace(/_/g, " ")}</span><time>{entry.time}</time><ChevronDown size={13} /></summary>
            <pre>{JSON.stringify(entry.payload, null, 2)}</pre>
          </details>)}</div>
          <div className="panel-safety"><ShieldCheck size={15} /><p><b>Safety guardrail active</b><br />Booking requires a spoken provider, time, and exact-cost read-back, followed by explicit verbal confirmation.</p></div>
          <div className="panel-disclaimer">Demo only · No real medical records or appointments are accessed.</div>
        </aside>
      </div>}
    </div>
  );
}

export default App;
