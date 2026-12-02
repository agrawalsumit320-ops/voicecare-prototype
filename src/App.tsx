import { useCallback, useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import {
  Activity, ArrowUpRight, AudioLines, BadgeCheck, CalendarDays, Check,
  ChevronDown, CircleHelp, Clock3, IndianRupee, Mic,
  PhoneCall, ShieldCheck, Sparkles, Stethoscope, X
} from "lucide-react";

type VoiceState = "idle" | "listening" | "thinking" | "speaking";
type Provider = {
  provider_id: string;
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

const API_WS = "wss://healnav-ai.onrender.com/ws/voice";

function formatTime() {
  return new Intl.DateTimeFormat("en-IN", { hour: "2-digit", minute: "2-digit", hour12: true }).format(new Date());
}

function App() {
  const [voiceState, setVoiceState] = useState<VoiceState>("idle");
  const [connected, setConnected] = useState(false);
  const [micActive, setMicActive] = useState(false);
  const [mode, setMode] = useState<"demo" | "live">("demo");
  const [caption, setCaption] = useState("");
  const [userCaption, setUserCaption] = useState("");
  const [input, setInput] = useState("");
  const [micError, setMicError] = useState("");
  const [panelOpen, setPanelOpen] = useState(false);
  const [providers, setProviders] = useState<Provider[]>([]);
  const [abha, setAbha] = useState<Record<string, unknown> | null>(null);
  const [booking, setBooking] = useState<Record<string, unknown> | null>(null);
  const [emergency, setEmergency] = useState<Emergency | null>(null);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [latency, setLatency] = useState<number | null>(null);
  const [tokens, setTokens] = useState({ prompt: 0, response: 0 });
  const [sessionCost, setSessionCost] = useState(4.5);
  const [bookingFee, setBookingFee] = useState(79);
  const [cac, setCac] = useState(45);
  const [demoHint, setDemoHint] = useState(false);
  const socketRef = useRef<WebSocket | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const workletRef = useRef<AudioWorkletNode | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const sourceNodesRef = useRef<AudioBufferSourceNode[]>([]);
  const nextPlayTimeRef = useRef(0);
  const turnStartedRef = useRef(0);
  const voiceStateRef = useRef<VoiceState>("idle");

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
        break;
      case "tool_call":
        if (data.name === "verify_abha_id") setAbha(data.result || null);
        if (data.name === "search_care_providers") setProviders(data.result?.providers || []);
        break;
      case "booking_receipt":
        setBooking(data.booking || null);
        break;
      case "emergency":
        setProviders([]);
        setAbha(null);
        setBooking(null);
        setEmergency(data as Emergency);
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
  }, [addLog, micActive, playPcm]);

  const connect = useCallback(() => {
    if (socketRef.current?.readyState === WebSocket.OPEN) return socketRef.current;
    const socket = new WebSocket(API_WS);
    socketRef.current = socket;
    socket.onopen = () => {
      setConnected(true);
      setMicError("");
      addLog("connected", { endpoint: "/ws/voice" });
    };
    socket.onmessage = handleEvent;
    socket.onerror = () => setMicError("Could not reach the voice service. Check that the backend is running.");
    socket.onclose = () => {
      setConnected(false);
      setMicActive(false);
      if (voiceStateRef.current !== "idle") updateVoiceState("idle");
    };
    return socket;
  }, [addLog, handleEvent]);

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
    setUserCaption(text);
    setCaption("");
    turnStartedRef.current = performance.now();
    updateVoiceState("thinking");
    const socket = socketRef.current;
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "text", text }));
    else {
      const fresh = connect();
      fresh.addEventListener("open", () => fresh.send(JSON.stringify({ type: "text", text })), { once: true });
    }
  };

  const toggleMic = () => {
    if (micActive) stopMicrophone();
    else void startMicrophone();
  };

  const stateLabel = voiceState === "listening" ? "I’m listening" : voiceState === "thinking" ? "One moment" : voiceState === "speaking" ? "HealNav AI is speaking" : "Tap to talk";
  const stateDescription = voiceState === "listening" ? "Go ahead, I’m here" : voiceState === "thinking" ? "Finding the right next step" : voiceState === "speaking" ? "You can interrupt me anytime" : "Talk naturally, in any language";
  const netPerBooking = bookingFee - sessionCost - cac;

  return (
    <div className="app-shell">
      <header className="topbar flex items-center justify-between">
        <a className="brand" href="#" aria-label="HealNav AI home">
          <span className="brand-mark"><AudioLines size={17} strokeWidth={2.2} /></span>
          <span className="brand-name">HealNav AI<span>.</span></span>
        </a>
        <div className="topbar-center"><span className="status-dot" /> YOUR HEALTH, HEARD</div>
        <button className={`system-toggle ${panelOpen ? "active" : ""}`} onClick={() => setPanelOpen(true)}>
          <Activity size={15} /><span>System & economics</span><ArrowUpRight size={14} />
        </button>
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
              <span className="live-pill"><span />{mode === "live" ? "GEMINI LIVE" : "DEMO MODE"}</span>
              <span className="secure-label"><ShieldCheck size={12} /> Private by design</span>
            </div>
          </section>

          {(userCaption || caption) && (
            <section className="captions" aria-live="polite">
              {userCaption && <div className="user-caption"><span>YOU</span>{userCaption}</div>}
              {caption && <div className="assistant-caption"><span>HealNav AI</span>{caption}</div>}
            </section>
          )}

          {micError && <div className="inline-alert"><CircleHelp size={15} />{micError}</div>}
          {demoHint && !connected && <div className="demo-note"><Sparkles size={14} /> Try the text demo below, or connect a Gemini API key for live voice.</div>}

          <form className="text-demo" onSubmit={sendText}>
            <input aria-label="Type a message" value={input} onChange={(event) => setInput(event.target.value)} placeholder="Or type a message to get started…" />
            <button type="submit" disabled={!input.trim()} aria-label="Send message"><ArrowUpRight size={17} /></button>
          </form>

          <div className="quick-prompts">
            <button onClick={() => setInput("I’m looking for a heart doctor nearby")}>Find a doctor <span>↗</span></button>
            <button onClick={() => setInput("Can you check my ABHA profile?")}>Check my ABHA <span>↗</span></button>
            <button onClick={() => setInput("I have chest pain")}>I need urgent help <span>↗</span></button>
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
          <div className="city-chip"><span className="city-pin">⌖</span><span><input id="user-city-input" defaultValue="Detecting location..." ref={(el) => { if (el && !el.dataset.gps) { el.dataset.gps = "1"; navigator.geolocation?.getCurrentPosition(async (pos) => { try { const r = await fetch(https://openstreetmap.org{pos.coords.latitude}&lon=${pos.coords.longitude}); const d = await r.json(); const c = d.address?.city || d.address?.town || d.address?.state_district || "Bahraich"; el.value = ${c}, ${d.address?.state || "Uttar Pradesh"}; } catch { el.value = "Bahraich, Uttar Pradesh"; } }, () => { el.value = "Bahraich, Uttar Pradesh"; }); } }} placeholder="Enter city..." className="bg-transparent font-semibold outline-none w-full" onKeyDown={(e) => { if (e.key === "Enter" && e.currentTarget.value.trim()) { setInput("Find clinics in " + e.currentTarget.value.trim()); } }} /></span></div>
          <div className="trust-note"><ShieldCheck size={14} /><span>HealNav AI helps you navigate care. It doesn’t replace a doctor.</span></div>
        </aside>
      </main>

      <footer className="footer"><span>BUILT FOR BHARAT <span className="footer-star">✳</span> MADE WITH CARE</span><span>English <i>·</i> हिन्दी <i>·</i> Hinglish</span></footer>

      {(providers.length > 0 || abha || booking || emergency) && (
        <div className="action-stack" aria-live="polite">
          {emergency && <article className="action-card emergency-card">
            <div className="action-title"><span className="emergency-icon"><PhoneCall size={16} /></span><div><small>URGENT · PLEASE ACT NOW</small><h3>Get emergency help</h3></div><button onClick={() => setEmergency(null)} aria-label="Dismiss"><X size={15} /></button></div>
            <p>{emergency.message}</p>
            <div className="emergency-actions">{emergency.emergency_numbers.map((number) => <a key={number} href={`tel:${number}`}><PhoneCall size={14} /> Call {number}</a>)}</div>
            <div className="ward"><b>Nearest listed emergency ward</b><span>{emergency.nearest_ward.name}</span><small>{emergency.nearest_ward.address}</small></div>
          </article>}
          {providers.length > 0 && <article className="action-card providers-card">
            <div className="action-title"><span className="action-icon green"><Stethoscope size={15} /></span><div><small>TRANSPARENT PRICING · INDORE</small><h3>Nearby care options</h3></div><button onClick={() => setProviders([])} aria-label="Dismiss"><X size={15} /></button></div>
            <div className="provider-list">{providers.slice(0, 3).map((provider) => <div className="provider-row" key={provider.provider_id}>
              <div className="provider-avatar">{provider.name.slice(0, 1)}</div><div className="provider-info"><b>{provider.name}</b><span>{provider.kind} · {provider.address}</span></div><div className="provider-price"><b>₹{provider.consultation_fee_inr}</b><small>consult</small></div>
            </div>)}</div>
            <div className="card-foot"><ShieldCheck size={13} /> Sandbox estimate · confirm other charges with provider</div>
          </article>}
          {abha && <article className="action-card abha-card">
            <div className="action-title"><span className="action-icon blue"><ShieldCheck size={15} /></span><div><small>ABDM SANDBOX · VERIFIED</small><h3>ABHA profile found</h3></div><button onClick={() => setAbha(null)} aria-label="Dismiss"><X size={15} /></button></div>
            <div className="abha-detail"><span>ABHA ID</span><b>{String(abha.abha_id)}</b><span className="consent-badge"><ShieldCheck size={12} /> Consent required for sharing</span></div>
          </article>}
          {booking && <article className="action-card booking-card">
            <div className="booking-success"><span><Check size={19} /></span><div><small>DEMO BOOKING CONFIRMED</small><h3>You’re all set.</h3></div></div>
            <div className="receipt-row"><CalendarDays size={15} /><span>{String(booking.slot_time)}</span><b>₹{String(booking.estimated_cost_inr)}</b></div>
            <div className="receipt-provider">{String(booking.provider)}</div><div className="booking-ref">REF {String(booking.booking_id)} · Sandbox only</div>
            <button className="dismiss-receipt" onClick={() => setBooking(null)}>Done <Check size={14} /></button>
          </article>}
        </div>
      )}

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
