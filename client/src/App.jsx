import { useState, useRef, useEffect } from "react";
import { MarkdownMessage } from "./MarkdownMessage";

const INITIAL_MESSAGE = {
  role: "assistant",
  content:
    "Olá! Sou o **ASUS Local AI** rodando localmente no seu **Asus V16**. Como posso ajudar com seu sistema, documentos ou código hoje?",
};

const CHATS_STORAGE_KEY = "asus_local_ai_chats";
const ACTIVE_CHAT_STORAGE_KEY = "asus_local_ai_active_chat_id";
const MODEL_STORAGE_KEY = "asus_local_ai_selected_model";
const PERSONALITY_STORAGE_KEY = "asus_local_ai_personality";
const MAX_TITLE_LENGTH = 36;

const PERSONALITIES = [
  {
    id: "geral",
    label: "🤖 Assistente Geral",
    prompt:
      "Você é o ASUS Local AI, um assistente pessoal inteligente, direto e prestativo rodando localmente no notebook ASUS V16 do usuário. Responda em português do Brasil de forma clara e objetiva.",
  },
  {
    id: "programador",
    label: "💻 Programador Sênior",
    prompt:
      "Você é um engenheiro de software sênior especialista em Node.js, React, Python e scripts Windows. Quando o usuário pedir para ler, criar ou editar arquivos em /home/fina/ASUS-Local-AI ou /home/fina/Projetos, use as ferramentas de arquivo (list_project_files, read_project_file, write_project_file_with_backup) enviando sempre o código completo e funcional. Quando precisar rodar comandos no terminal (npm, node, git, scripts), use a ferramenta run_terminal_command.",
  },
  {
    id: "analista",
    label: "📄 Analista de Documentos",
    prompt:
      "Você é um analista rigoroso de documentos. Baseie suas respostas estritamente nos trechos de contexto fornecidos pelo sistema RAG. Se a informação não estiver nos documentos, diga claramente que não encontrou no material.",
  },
  {
    id: "resumo",
    label: "🎯 Resumo Ultra-Direto",
    prompt:
      "Responda sempre em tópicos curtos e objetivos, indo direto ao ponto em no máximo 5 linhas, sem introduções ou conclusões.",
  },
];

const createChatId = () =>
  typeof crypto !== "undefined" && crypto.randomUUID
    ? crypto.randomUUID()
    : `chat-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

const generateChatTitle = (firstUserMessage) => {
  const normalized = (firstUserMessage || "").replace(/\s+/g, " ").trim();
  if (!normalized) return "Nova conversa";
  if (normalized.length <= MAX_TITLE_LENGTH) return normalized;
  return `${normalized.slice(0, MAX_TITLE_LENGTH).trimEnd()}...`;
};

const loadSavedChats = () => {
  try {
    const raw = localStorage.getItem(CHATS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (chat) =>
        chat &&
        typeof chat.id === "string" &&
        typeof chat.title === "string" &&
        Array.isArray(chat.messages) &&
        chat.messages.length > 0,
    );
  } catch {
    return [];
  }
};

const parseSseLine = (rawLine) => {
  const cleanLine = rawLine.trim();
  if (!cleanLine.startsWith("data:")) {
    return { done: false, token: null, approvalRequired: null };
  }

  const payload = cleanLine.replace(/^data:\s*/, "");
  if (payload === "[DONE]") {
    return { done: true, token: null, approvalRequired: null };
  }

  let parsed;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return { done: false, token: null, approvalRequired: null };
  }

  if (parsed.error) {
    throw new Error(parsed.error);
  }

  if (parsed.approval_required) {
    return {
      done: false,
      token: null,
      approvalRequired: parsed.approval_required,
    };
  }

  return {
    done: false,
    token: typeof parsed.token === "string" ? parsed.token : null,
    approvalRequired: null,
  };
};

const fetchAvailableModels = async (signal) => {
  try {
    const res = await fetch("http://127.0.0.1:3001/api/models", { signal });
    const data = await res.json().catch(() => null);

    if (!res.ok) {
      return {
        aborted: false,
        online: false,
        models: [],
        error: data?.error || "LM Studio offline ou inacessível no momento.",
      };
    }

    const list = Array.isArray(data?.models) ? data.models : [];
    return {
      aborted: false,
      online: true,
      models: list,
      error: list.length === 0 ? "Nenhum modelo carregado no LM Studio." : "",
    };
  } catch (err) {
    if (err?.name === "AbortError") {
      return { aborted: true };
    }
    return {
      aborted: false,
      online: false,
      models: [],
      error: "Não foi possível consultar /api/models no servidor local.",
    };
  }
};

const requestRagSources = async (signal) => {
  try {
    const res = await fetch("http://127.0.0.1:3001/api/rag/sources", {
      signal,
    });
    const data = await res.json().catch(() => null);

    if (!res.ok) {
      return {
        aborted: false,
        sources: null,
        error: data?.error || "Erro ao carregar documentos do RAG.",
      };
    }

    return {
      aborted: false,
      sources: Array.isArray(data?.sources) ? data.sources : [],
      error: "",
    };
  } catch (err) {
    if (err?.name === "AbortError") {
      return { aborted: true };
    }
    console.error("Erro ao consultar fontes RAG:", err);
    return {
      aborted: false,
      sources: null,
      error: "Não foi possível carregar os documentos.",
    };
  }
};

export default function App() {
  const [chats, setChats] = useState(() => loadSavedChats());
  const [activeChatId, setActiveChatId] = useState(() => {
    try {
      const savedActiveId = localStorage.getItem(ACTIVE_CHAT_STORAGE_KEY);
      const savedChats = loadSavedChats();
      return savedChats.some((chat) => chat.id === savedActiveId)
        ? savedActiveId
        : null;
    } catch {
      return null;
    }
  });
  const [messages, setMessages] = useState(() => {
    try {
      const savedActiveId = localStorage.getItem(ACTIVE_CHAT_STORAGE_KEY);
      const savedChats = loadSavedChats();
      const activeChat = savedChats.find((chat) => chat.id === savedActiveId);
      return activeChat ? activeChat.messages : [INITIAL_MESSAGE];
    } catch {
      return [INITIAL_MESSAGE];
    }
  });
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);

  // Estado para Aprovação Humana de Comandos no Terminal
  const [pendingApproval, setPendingApproval] = useState(null);
  const [approvalSubmitting, setApprovalSubmitting] = useState(false);

  // Estados do Seletor de Modelos (LM Studio)
  const [models, setModels] = useState([]);
  const [selectedModel, setSelectedModel] = useState(() => {
    try {
      return localStorage.getItem(MODEL_STORAGE_KEY) || "";
    } catch {
      return "";
    }
  });
  const [loadingModels, setLoadingModels] = useState(true);
  const [modelsError, setModelsError] = useState("");
  const [lmOnline, setLmOnline] = useState(true);

  // Estado do Seletor de Personalidades (System Prompt)
  const [selectedPersonality, setSelectedPersonality] = useState(() => {
    try {
      const saved = localStorage.getItem(PERSONALITY_STORAGE_KEY);
      return PERSONALITIES.some((p) => p.id === saved)
        ? saved
        : PERSONALITIES[0].id;
    } catch {
      return PERSONALITIES[0].id;
    }
  });

  const activePersonality =
    PERSONALITIES.find((p) => p.id === selectedPersonality) || PERSONALITIES[0];

  // Estados do RAG (Upload e Gerenciamento de Documentos)
  const [uploading, setUploading] = useState(false);
  const [uploadedDocs, setUploadedDocs] = useState([]);
  const [ragSources, setRagSources] = useState([]);
  const [loadingRagSources, setLoadingRagSources] = useState(true);
  const [ragActionLoading, setRagActionLoading] = useState(false);
  const [ragError, setRagError] = useState("");
  const fileInputRef = useRef(null);

  // Estados de Voz (Whisper STT + Windows TTS)
  const [isListening, setIsListening] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [autoSpeak, setAutoSpeak] = useState(false);
  const [isSpeaking, setIsSpeaking] = useState(false);
  const mediaRecorderRef = useRef(null);
  const audioChunksRef = useRef([]);

  // Estado do Monitor de Hardware ao Vivo (CPU, RAM, GPU, Temp, Bateria)
  const [stats, setStats] = useState({
    cpu: 0,
    ramUsed: "0.0",
    ramTotal: "16.0",
    ramPercent: 0,
    temp: null,
    battery: 100,
    isCharging: false,
    gpuName: "GPU",
    gpuUsage: null,
    gpuTemp: null,
    gpuVramUsed: null,
    gpuVramTotal: null,
  });

  const messagesEndRef = useRef(null);
  const abortControllerRef = useRef(null);
  const autoSpeakRef = useRef(autoSpeak);

  useEffect(() => {
    autoSpeakRef.current = autoSpeak;
  }, [autoSpeak]);

  useEffect(() => {
    return () => {
      abortControllerRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, pendingApproval]);

  // Persistência automática do histórico de conversas no localStorage
  useEffect(() => {
    try {
      localStorage.setItem(CHATS_STORAGE_KEY, JSON.stringify(chats));
    } catch (err) {
      console.error("Erro ao salvar histórico no localStorage:", err);
    }
  }, [chats]);

  useEffect(() => {
    try {
      if (activeChatId) {
        localStorage.setItem(ACTIVE_CHAT_STORAGE_KEY, activeChatId);
      } else {
        localStorage.removeItem(ACTIVE_CHAT_STORAGE_KEY);
      }
    } catch {
      // Silencia erro caso localStorage esteja indisponível
    }
  }, [activeChatId]);

  useEffect(() => {
    try {
      if (selectedModel) {
        localStorage.setItem(MODEL_STORAGE_KEY, selectedModel);
      }
    } catch {
      // Silencia erro caso localStorage esteja indisponível
    }
  }, [selectedModel]);

  useEffect(() => {
    try {
      localStorage.setItem(PERSONALITY_STORAGE_KEY, activePersonality.id);
    } catch {
      // Silencia erro caso localStorage esteja indisponível
    }
  }, [activePersonality.id]);

  const applyModelsResult = (result) => {
    if (!result || result.aborted) return;

    setLmOnline(result.online);
    setModels(result.models);
    setModelsError(result.error);

    if (result.models.length > 0) {
      setSelectedModel((prev) => {
        let saved = prev;
        if (!saved) {
          try {
            saved = localStorage.getItem(MODEL_STORAGE_KEY) || "";
          } catch {
            saved = "";
          }
        }
        if (saved && result.models.some((m) => m.id === saved)) {
          return saved;
        }
        const preferred =
          result.models.find((m) => !m.isEmbedding) || result.models[0];
        return preferred.id;
      });
    }
  };

  useEffect(() => {
    const controller = new AbortController();
    fetchAvailableModels(controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      applyModelsResult(result);
      setLoadingModels(false);
    });
    return () => controller.abort();
  }, []);

  const handleRefreshModels = async () => {
    if (loading || loadingModels) return;
    setLoadingModels(true);
    const result = await fetchAvailableModels();
    applyModelsResult(result);
    setLoadingModels(false);
  };

  // Listagem de documentos indexados na base RAG
  const applyRagSourcesResult = (result) => {
    if (!result || result.aborted) return;
    if (Array.isArray(result.sources)) {
      setRagSources(result.sources);
    }
    setRagError(result.error || "");
  };

  const fetchRagSources = async () => {
    const result = await requestRagSources();
    applyRagSourcesResult(result);
    setLoadingRagSources(false);
  };

  useEffect(() => {
    const controller = new AbortController();
    requestRagSources(controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      applyRagSourcesResult(result);
      setLoadingRagSources(false);
    });
    return () => controller.abort();
  }, []);

  // Polling de Telemetria a cada 3 segundos
  useEffect(() => {
    let active = true;

    const fetchStats = async () => {
      if (document.hidden) return;
      try {
        const res = await fetch("http://127.0.0.1:3001/api/stats");
        if (res.ok && active) {
          const data = await res.json();
          setStats((prev) => ({ ...prev, ...data }));
        }
      } catch {
        // Silencia erro temporário caso o servidor esteja reiniciando
      }
    };

    fetchStats();
    const interval = setInterval(fetchStats, 3000);
    return () => {
      active = false;
      clearInterval(interval);
    };
  }, []);

  const upsertChatMessages = (chatId, nextMessages) => {
    const firstUserMsg = nextMessages.find((msg) => msg.role === "user");
    if (!firstUserMsg) return;

    const generatedTitle = generateChatTitle(firstUserMsg.content);

    setChats((prev) => {
      const existingIndex = prev.findIndex((chat) => chat.id === chatId);
      if (existingIndex !== -1) {
        const updated = [...prev];
        const existing = updated[existingIndex];
        updated[existingIndex] = {
          ...existing,
          title: existing.title || generatedTitle,
          messages: nextMessages,
          updatedAt: Date.now(),
        };
        return updated;
      }

      return [
        {
          id: chatId,
          title: generatedTitle,
          messages: nextMessages,
          updatedAt: Date.now(),
        },
        ...prev,
      ];
    });
  };

  const handleNewChat = () => {
    if (loading) return;
    stopSpeaking();
    setPendingApproval(null);
    setActiveChatId(null);
    setMessages([INITIAL_MESSAGE]);
  };

  const handleSelectChat = (chat) => {
    if (loading || !chat) return;
    stopSpeaking();
    setPendingApproval(null);
    setActiveChatId(chat.id);
    setMessages(chat.messages);
  };

  const handleDeleteChat = (e, chatId) => {
    e.stopPropagation();
    if (loading) return;

    setChats((prev) => prev.filter((chat) => chat.id !== chatId));
    if (activeChatId === chatId) {
      stopSpeaking();
      setPendingApproval(null);
      setActiveChatId(null);
      setMessages([INITIAL_MESSAGE]);
    }
  };

  // ==========================================
  // APROVAÇÃO HUMANA DE COMANDOS NO TERMINAL
  // ==========================================
  const handleCommandDecision = async (approved) => {
    if (!pendingApproval || approvalSubmitting) return;
    setApprovalSubmitting(true);
    try {
      await fetch("http://127.0.0.1:3001/api/approve-command", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          approvalId: pendingApproval.id || pendingApproval.approvalId,
          approved,
        }),
      });
    } catch (err) {
      console.error("Erro ao enviar decisão de comando:", err);
    } finally {
      setApprovalSubmitting(false);
      setPendingApproval(null);
    }
  };

  // ==========================================
  // FUNÇÕES DE VOZ (TTS - LER EM PORTUGUÊS)
  // ==========================================
  const speakText = async (textToRead) => {
    if (!textToRead) return;
    setIsSpeaking(true);
    try {
      await fetch("http://127.0.0.1:3001/api/speak", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: textToRead }),
      });
    } catch (err) {
      console.error("Erro ao sintetizar voz:", err);
    } finally {
      setTimeout(() => setIsSpeaking(false), 1500);
    }
  };

  const stopSpeaking = async () => {
    setIsSpeaking(false);
    await fetch("http://127.0.0.1:3001/api/stop-speak", {
      method: "POST",
    }).catch(() => {});
  };

  // ==========================================
  // FUNÇÕES DE MICROFONE (WHISPER LOCAL)
  // ==========================================
  const toggleVoiceInput = async () => {
    if (isListening && mediaRecorderRef.current) {
      mediaRecorderRef.current.stop();
      setIsListening(false);
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mediaRecorder = new MediaRecorder(stream);
      mediaRecorderRef.current = mediaRecorder;
      audioChunksRef.current = [];

      mediaRecorder.ondataavailable = (event) => {
        if (event.data.size > 0) {
          audioChunksRef.current.push(event.data);
        }
      };

      mediaRecorder.onstop = async () => {
        stream.getTracks().forEach((track) => track.stop());

        const audioBlob = new Blob(audioChunksRef.current, {
          type: "audio/webm",
        });

        const formData = new FormData();
        formData.append("audio", audioBlob, "gravacao.webm");

        setTranscribing(true);
        try {
          const response = await fetch("http://127.0.0.1:3001/api/transcribe", {
            method: "POST",
            body: formData,
          });
          const data = await response.json();

          if (!response.ok) {
            throw new Error(data.error || "Erro na transcrição.");
          }

          if (data.text) {
            setInput((prev) =>
              prev ? `${prev.trim()} ${data.text}` : data.text,
            );
          }
        } catch (err) {
          console.error("Erro ao transcrever:", err);
          alert(`Erro no Whisper local: ${err.message}`);
        } finally {
          setTranscribing(false);
        }
      };

      mediaRecorder.start();
      setIsListening(true);
    } catch (err) {
      console.error("Permissão de microfone negada:", err);
      alert("Não foi possível acessar o microfone. Verifique a permissão.");
    }
  };

  // ==========================================
  // UPLOAD DE DOCUMENTOS PARA O RAG
  // ==========================================
  const handleFileUpload = async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;

    setUploading(true);
    const formData = new FormData();
    formData.append("file", file);

    try {
      const response = await fetch("http://127.0.0.1:3001/api/upload", {
        method: "POST",
        body: formData,
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.error || "Erro ao enviar arquivo.");
      }

      setUploadedDocs((prev) =>
        prev.includes(file.name) ? prev : [...prev, file.name],
      );
      await fetchRagSources();
    } catch (error) {
      console.error("Erro no upload RAG:", error);
      alert(`Falha ao indexar arquivo: ${error.message}`);
    } finally {
      setUploading(false);
      if (fileInputRef.current) {
        fileInputRef.current.value = "";
      }
    }
  };

  const handleDeleteRagSource = async (sourceName) => {
    if (ragActionLoading || uploading) return;
    setRagActionLoading(true);
    setRagError("");

    try {
      const res = await fetch(
        `http://127.0.0.1:3001/api/rag/sources/${encodeURIComponent(sourceName)}`,
        { method: "DELETE" },
      );
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        throw new Error(data?.error || "Erro ao remover documento.");
      }
      setUploadedDocs((prev) => prev.filter((doc) => doc !== sourceName));
      await fetchRagSources();
    } catch (err) {
      console.error("Erro ao remover documento RAG:", err);
      setRagError(err.message || "Falha ao remover documento.");
    } finally {
      setRagActionLoading(false);
    }
  };

  const handleClearRag = async () => {
    if (ragActionLoading || uploading || ragSources.length === 0) return;
    setRagActionLoading(true);
    setRagError("");

    try {
      const res = await fetch("http://127.0.0.1:3001/api/rag/clear", {
        method: "DELETE",
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        throw new Error(data?.error || "Erro ao limpar base RAG.");
      }
      setUploadedDocs([]);
      await fetchRagSources();
    } catch (err) {
      console.error("Erro ao limpar base RAG:", err);
      setRagError(err.message || "Falha ao limpar a base RAG.");
    } finally {
      setRagActionLoading(false);
    }
  };

  // ==========================================
  // ENVIO DE MENSAGEM E STREAMING SSE
  // ==========================================
  const stopGeneration = () => {
    setPendingApproval(null);
    abortControllerRef.current?.abort();
  };

  const sendMessage = async (e) => {
    if (e) e.preventDefault();
    const trimmed = input.trim();
    if (!trimmed || loading || uploading || transcribing) return;

    const userMsg = { role: "user", content: trimmed };
    const updatedMessages = [...messages, userMsg];
    const chatId = activeChatId || createChatId();

    if (!activeChatId) {
      setActiveChatId(chatId);
    }

    const initialMessages = [
      ...updatedMessages,
      { role: "assistant", content: "" },
    ];
    setMessages(initialMessages);
    upsertChatMessages(chatId, updatedMessages);
    setInput("");
    setLoading(true);
    setPendingApproval(null);

    const controller = new AbortController();
    abortControllerRef.current = controller;

    let fullAssistantReply = "";

    try {
      const response = await fetch("http://127.0.0.1:3001/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          messages: updatedMessages,
          systemPrompt: activePersonality.prompt,
          ...(selectedModel ? { model: selectedModel } : {}),
        }),
        signal: controller.signal,
      });

      if (!response.ok || !response.body) {
        const errData = await response.json().catch(() => null);
        throw new Error(
          errData?.error || "Falha ao conectar com o servidor local.",
        );
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder("utf-8");
      let buffer = "";
      let streamDone = false;

      while (!streamDone) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() || "";

        for (const line of lines) {
          const event = parseSseLine(line);
          if (event.approvalRequired) {
            setPendingApproval(event.approvalRequired);
          }
          if (event.token) {
            fullAssistantReply += event.token;
            setMessages([
              ...updatedMessages,
              { role: "assistant", content: fullAssistantReply },
            ]);
          }
          if (event.done) {
            streamDone = true;
            break;
          }
        }
      }

      if (!streamDone && buffer.trim()) {
        const event = parseSseLine(buffer);
        if (event.approvalRequired) {
          setPendingApproval(event.approvalRequired);
        }
        if (event.token) {
          fullAssistantReply += event.token;
        }
      }

      const finalMessages = fullAssistantReply
        ? [
            ...updatedMessages,
            { role: "assistant", content: fullAssistantReply },
          ]
        : updatedMessages;

      setMessages(finalMessages);
      upsertChatMessages(chatId, finalMessages);

      if (autoSpeakRef.current && fullAssistantReply) {
        speakText(fullAssistantReply);
      }
    } catch (err) {
      if (err?.name === "AbortError") {
        const stoppedMessages = fullAssistantReply
          ? [
              ...updatedMessages,
              { role: "assistant", content: fullAssistantReply },
            ]
          : updatedMessages;
        setMessages(stoppedMessages);
        upsertChatMessages(chatId, stoppedMessages);
      } else {
        const errorContent = fullAssistantReply
          ? `${fullAssistantReply}\n\n**Erro:** ${err.message}`
          : `**Erro:** ${err.message}`;
        const errorMessages = [
          ...updatedMessages,
          {
            role: "assistant",
            content: errorContent,
          },
        ];
        setMessages(errorMessages);
        upsertChatMessages(chatId, errorMessages);
      }
    } finally {
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
      }
      setPendingApproval(null);
      setLoading(false);
      fetchRagSources();
    }
  };

  const handleKeyDown = (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      sendMessage();
    }
  };

  // Cor dinâmica das barras de progresso
  const getBarColor = (percent) => {
    if (percent >= 85) return "bg-rose-500";
    if (percent >= 65) return "bg-amber-400";
    return "bg-sky-400";
  };

  return (
    <div className="flex h-screen w-full overflow-hidden bg-[#060b14] text-slate-100">
      {/* ==========================================
          BARRA LATERAL ESQUERDA
      ========================================== */}
      <aside className="flex w-72 shrink-0 flex-col justify-between border-r border-slate-800/80 bg-[#09101d] p-4">
        <div className="space-y-4 overflow-y-auto pr-1">
          {/* Logo / Título */}
          <div className="flex items-center gap-2.5 px-1">
            <span className="h-2.5 w-2.5 rounded-full bg-sky-400 shadow-[0_0_8px_#38bdf8]" />
            <h1 className="text-lg font-bold tracking-tight text-white">
              ASUS Local AI
            </h1>
          </div>

          {/* Botão Nova Conversa */}
          <button
            type="button"
            onClick={handleNewChat}
            disabled={loading}
            className="w-full rounded-xl bg-blue-600 px-4 py-2.5 text-sm font-medium text-white shadow-sm transition hover:bg-blue-500 disabled:cursor-not-allowed disabled:opacity-60"
          >
            + Nova conversa
          </button>

          {/* Histórico de Conversas Salvas */}
          <div className="space-y-1.5">
            <div className="px-1 text-[11px] font-semibold tracking-wider text-slate-400 uppercase">
              Histórico
            </div>
            <div className="max-h-48 space-y-1 overflow-y-auto pr-1">
              {chats.length === 0 ? (
                <p className="rounded-lg border border-dashed border-slate-800 px-3 py-2.5 text-xs text-slate-500">
                  Nenhuma conversa salva ainda.
                </p>
              ) : (
                chats.map((chat) => {
                  const isActive = chat.id === activeChatId;
                  return (
                    <div
                      key={chat.id}
                      className={`group flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 transition ${
                        isActive
                          ? "border-sky-500/50 bg-sky-500/15 text-sky-200"
                          : "border-slate-800/80 bg-slate-900/50 text-slate-300 hover:border-slate-700 hover:bg-slate-800/80"
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => handleSelectChat(chat)}
                        disabled={loading}
                        title={chat.title}
                        className="min-w-0 flex-1 truncate text-left text-xs font-medium disabled:cursor-not-allowed"
                      >
                        {chat.title}
                      </button>
                      <button
                        type="button"
                        onClick={(e) => handleDeleteChat(e, chat.id)}
                        disabled={loading}
                        title="Excluir conversa"
                        aria-label={`Excluir conversa ${chat.title}`}
                        className="shrink-0 rounded p-1 text-xs opacity-50 transition group-hover:opacity-100 hover:bg-rose-500/20 hover:text-rose-300 disabled:cursor-not-allowed"
                      >
                        🗑️
                      </button>
                    </div>
                  );
                })
              )}
            </div>
          </div>

          {/* ==========================================
              MONITOR DE HARDWARE AO VIVO (ASUS V16)
          ========================================== */}
          <div className="rounded-xl border border-slate-800 bg-[#0d1626] p-3.5 space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-semibold tracking-wider text-slate-400 uppercase">
                Hardware Asus V16
              </span>
              <span className="flex items-center gap-1.5 text-[10px] font-medium text-emerald-400">
                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-400" />
                AO VIVO
              </span>
            </div>

            {/* CPU */}
            <div>
              <div className="mb-1 flex justify-between text-xs">
                <span className="text-slate-400">CPU</span>
                <span className="font-mono font-semibold text-slate-200">
                  {stats.cpu}%
                </span>
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-800">
                <div
                  className={`h-full transition-all duration-500 ${getBarColor(stats.cpu)}`}
                  style={{ width: `${Math.min(100, stats.cpu)}%` }}
                />
              </div>
            </div>

            {/* RAM */}
            <div>
              <div className="mb-1 flex justify-between text-xs">
                <span className="text-slate-400">RAM</span>
                <span className="font-mono font-semibold text-slate-200">
                  {stats.ramUsed} / {stats.ramTotal} GB ({stats.ramPercent}%)
                </span>
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-800">
                <div
                  className={`h-full transition-all duration-500 ${getBarColor(stats.ramPercent)}`}
                  style={{ width: `${Math.min(100, stats.ramPercent)}%` }}
                />
              </div>
            </div>

            {/* GPU DEDICADA / INTEGRADA */}
            <div>
              <div className="mb-1 flex justify-between text-xs">
                <span
                  className="max-w-[130px] truncate text-slate-400"
                  title={stats.gpuName}
                >
                  GPU ({stats.gpuName})
                </span>
                <span className="font-mono font-semibold text-slate-200">
                  {stats.gpuUsage !== null ? `${stats.gpuUsage}%` : "N/D"}
                </span>
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-800">
                <div
                  className={`h-full transition-all duration-500 ${getBarColor(stats.gpuUsage || 0)}`}
                  style={{
                    width: `${Math.min(100, stats.gpuUsage || 0)}%`,
                  }}
                />
              </div>
              {(stats.gpuVramUsed || stats.gpuTemp !== null) && (
                <div className="mt-1 flex justify-between text-[10px] text-slate-400 font-mono">
                  <span>
                    {stats.gpuVramUsed && stats.gpuVramTotal
                      ? `VRAM: ${stats.gpuVramUsed}/${stats.gpuVramTotal} GB`
                      : ""}
                  </span>
                  <span>
                    {stats.gpuTemp !== null ? `${stats.gpuTemp}°C` : ""}
                  </span>
                </div>
              )}
            </div>

            {/* Temperatura CPU & Bateria */}
            <div className="grid grid-cols-2 gap-2 pt-0.5">
              <div className="rounded-lg border border-slate-800/80 bg-slate-900/70 p-2">
                <div className="text-[10px] text-slate-400">Temp. CPU</div>
                <div
                  className={`mt-0.5 font-mono text-xs font-bold ${
                    stats.temp && stats.temp >= 80
                      ? "text-rose-400"
                      : "text-sky-300"
                  }`}
                >
                  {stats.temp ? `${stats.temp}°C` : "N/D"}
                </div>
              </div>

              <div className="rounded-lg border border-slate-800/80 bg-slate-900/70 p-2">
                <div className="text-[10px] text-slate-400">Bateria</div>
                <div className="mt-0.5 font-mono text-xs font-bold text-emerald-400">
                  {stats.battery}% {stats.isCharging ? "⚡" : ""}
                </div>
              </div>
            </div>
          </div>

          {/* Controle de Síntese de Voz (TTS) */}
          <div className="rounded-xl border border-slate-800 bg-[#0d1626] p-3.5 space-y-2.5">
            <div className="text-[11px] font-semibold tracking-wider text-slate-400 uppercase">
              Síntese de Voz (TTS)
            </div>

            <button
              type="button"
              onClick={() => setAutoSpeak((prev) => !prev)}
              className={`flex w-full items-center justify-between rounded-lg border px-3 py-2 text-xs font-medium transition ${
                autoSpeak
                  ? "border-sky-500/50 bg-sky-500/15 text-sky-300"
                  : "border-slate-700/70 bg-slate-900/60 text-slate-300 hover:bg-slate-800"
              }`}
            >
              <span>Voz Automática</span>
              <span
                className={`rounded px-1.5 py-0.5 text-[10px] font-bold ${
                  autoSpeak
                    ? "bg-sky-500 text-slate-950"
                    : "bg-slate-700 text-slate-300"
                }`}
              >
                {autoSpeak ? "ON" : "OFF"}
              </span>
            </button>

            {isSpeaking && (
              <button
                type="button"
                onClick={stopSpeaking}
                className="w-full rounded-lg border border-rose-500/40 bg-rose-500/15 px-3 py-1.5 text-xs font-medium text-rose-300 transition hover:bg-rose-500/25"
              >
                ⏹ Parar Fala
              </button>
            )}
          </div>

          {/* Base de Conhecimento (RAG) */}
          <div className="rounded-xl border border-slate-800 bg-[#0d1626] p-3.5 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[10px] font-semibold tracking-wider text-slate-400 uppercase">
                BASE DE CONHECIMENTO (RAG)
              </span>
              {ragSources.length > 0 && (
                <button
                  type="button"
                  onClick={handleClearRag}
                  disabled={ragActionLoading || uploading}
                  title="Remover todos os documentos da base RAG"
                  className="shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium text-rose-400 transition hover:bg-rose-500/15 hover:text-rose-300 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  Limpar tudo
                </button>
              )}
            </div>

            {ragError && (
              <p className="text-[11px] text-rose-400">{ragError}</p>
            )}

            <div className="max-h-36 space-y-1 overflow-y-auto pr-1">
              {loadingRagSources && ragSources.length === 0 ? (
                <p className="rounded-lg border border-dashed border-slate-800 px-3 py-2 text-xs text-slate-500">
                  Carregando documentos...
                </p>
              ) : ragSources.length === 0 ? (
                <p className="rounded-lg border border-dashed border-slate-800 px-3 py-2 text-xs text-slate-500">
                  Nenhum documento indexado
                </p>
              ) : (
                ragSources.map((item) => {
                  const sourceName = item.source || item.name;
                  const chunkCount =
                    typeof item.chunks === "number" ? item.chunks : null;
                  return (
                    <div
                      key={sourceName}
                      className="group flex items-center justify-between gap-1.5 rounded-lg border border-slate-800/80 bg-slate-900/50 px-2.5 py-1.5 text-slate-300 transition hover:border-slate-700 hover:bg-slate-800/80"
                    >
                      <div
                        className="min-w-0 flex-1"
                        title={
                          chunkCount !== null
                            ? `${sourceName} (${chunkCount} ${chunkCount === 1 ? "trecho" : "trechos"})`
                            : sourceName
                        }
                      >
                        <div className="truncate text-xs font-medium text-slate-200">
                          {sourceName}
                        </div>
                        {chunkCount !== null && (
                          <div className="font-mono text-[10px] text-slate-400">
                            {chunkCount}{" "}
                            {chunkCount === 1 ? "trecho" : "trechos"}
                          </div>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() => handleDeleteRagSource(sourceName)}
                        disabled={ragActionLoading || uploading}
                        title={`Excluir ${sourceName} do índice RAG`}
                        aria-label={`Excluir ${sourceName}`}
                        className="shrink-0 rounded p-1 text-xs opacity-50 transition group-hover:opacity-100 hover:bg-rose-500/20 hover:text-rose-300 disabled:cursor-not-allowed disabled:opacity-30"
                      >
                        🗑️
                      </button>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </div>

        {/* Rodapé da Barra Lateral */}
        <div className="mt-3 rounded-xl border border-slate-800/90 bg-[#0d1626] p-3">
          <div className="flex items-center gap-2 text-xs font-medium text-slate-200">
            <span
              className={`h-2 w-2 rounded-full ${
                lmOnline ? "bg-emerald-400" : "bg-rose-400"
              }`}
            />
            <span>{lmOnline ? "LM Studio Local" : "LM Studio Offline"}</span>
          </div>
          <p
            className="mt-1 truncate text-[11px] text-slate-400"
            title={modelsError || selectedModel || "Modelo padrão"}
          >
            {modelsError
              ? modelsError
              : `${selectedModel || "Modelo padrão"} + Whisper + Vectra RAG`}
          </p>
        </div>
      </aside>

      {/* ==========================================
          ÁREA PRINCIPAL DO CHAT
      ========================================== */}
      <main className="flex min-w-0 flex-1 flex-col">
        {/* Cabeçalho Superior Ajustado (Sem corte na direita) */}
        <header className="flex h-14 shrink-0 items-center justify-between gap-3 border-b border-slate-800/80 bg-[#09101d]/80 px-6 backdrop-blur">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="shrink-0 font-semibold text-white">
              ASUS Local AI
            </span>
            <span className="hidden rounded-md border border-slate-700/80 bg-slate-800/80 px-2 py-0.5 text-xs text-slate-300 sm:inline-block">
              Chat local
            </span>
          </div>

          <div className="flex items-center gap-2">
            {/* Seletor de Personalidades (System Prompt) */}
            <div className="flex min-h-[34px] items-center gap-1.5 rounded-lg border border-slate-700/80 bg-slate-900/75 px-2.5 py-1 backdrop-blur-md">
              <select
                aria-label="Selecionar personalidade do assistente"
                value={activePersonality.id}
                onChange={(e) => setSelectedPersonality(e.target.value)}
                disabled={loading}
                title={activePersonality.prompt}
                className="max-w-[160px] cursor-pointer truncate bg-transparent text-xs font-medium text-slate-200 focus:outline-none disabled:cursor-not-allowed disabled:opacity-60 sm:max-w-[210px]"
              >
                {PERSONALITIES.map((personality) => (
                  <option
                    key={personality.id}
                    value={personality.id}
                    className="bg-[#0d1626] text-slate-100"
                  >
                    {personality.label}
                  </option>
                ))}
              </select>
            </div>

            {/* Seletor de Modelos (LM Studio) */}
            <div className="flex items-center gap-1.5 rounded-lg border border-slate-700/80 bg-slate-900/75 px-2.5 py-1 backdrop-blur-md">
              <span
                className={`h-2 w-2 shrink-0 rounded-full ${
                  loadingModels
                    ? "animate-pulse bg-amber-400"
                    : lmOnline && models.length > 0
                      ? "bg-emerald-400 shadow-[0_0_6px_#34d399]"
                      : "bg-rose-400"
                }`}
                title={
                  modelsError ||
                  (models.length > 0
                    ? `LM Studio online (${models.length} modelo(s))`
                    : "Status do LM Studio")
                }
              />
              <select
                aria-label="Selecionar modelo do LM Studio"
                value={
                  models.some((m) => m.id === selectedModel)
                    ? selectedModel
                    : ""
                }
                onChange={(e) => setSelectedModel(e.target.value)}
                disabled={loading || loadingModels || models.length === 0}
                title={modelsError || selectedModel || "Selecione um modelo"}
                className="max-w-[170px] cursor-pointer truncate bg-transparent text-xs font-medium text-slate-200 focus:outline-none disabled:cursor-not-allowed disabled:opacity-60 sm:max-w-[240px]"
              >
                {loadingModels && models.length === 0 ? (
                  <option value="" className="bg-[#0d1626] text-slate-300">
                    Carregando modelos...
                  </option>
                ) : models.length === 0 ? (
                  <option value="" className="bg-[#0d1626] text-rose-300">
                    {lmOnline ? "Nenhum modelo carregado" : "LM Studio offline"}
                  </option>
                ) : (
                  models.map((m) => (
                    <option
                      key={m.id}
                      value={m.id}
                      className="bg-[#0d1626] text-slate-100"
                    >
                      {m.isEmbedding ? `${m.id} (embedding)` : m.id}
                    </option>
                  ))
                )}
              </select>
              <button
                type="button"
                onClick={handleRefreshModels}
                disabled={loading || loadingModels}
                title={
                  modelsError
                    ? `${modelsError} Clique para tentar novamente.`
                    : "Atualizar lista de modelos do LM Studio"
                }
                aria-label="Atualizar lista de modelos"
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-slate-700/70 bg-slate-800/80 text-xs text-slate-300 transition hover:border-sky-500/50 hover:bg-slate-800 hover:text-sky-300 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <span
                  className={loadingModels ? "inline-block animate-spin" : ""}
                >
                  🔄
                </span>
              </button>
            </div>

            {isSpeaking && (
              <button
                type="button"
                onClick={stopSpeaking}
                className="flex items-center gap-1.5 rounded-lg border border-rose-500/40 bg-rose-500/15 px-2.5 py-1 text-xs font-medium text-rose-300 transition hover:bg-rose-500/25"
              >
                <span>⏹</span>
                <span>Parar</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => setAutoSpeak((prev) => !prev)}
              title="Alternar leitura automática das respostas"
              className={`flex items-center gap-1.5 rounded-lg border px-3 py-1 text-xs font-medium transition ${
                autoSpeak
                  ? "border-sky-500/50 bg-sky-500/15 text-sky-300"
                  : "border-slate-700/80 bg-slate-800/70 text-slate-300 hover:bg-slate-800"
              }`}
            >
              <span>{autoSpeak ? "🔊" : "🔇"}</span>
              <span>TTS: {autoSpeak ? "ON" : "OFF"}</span>
            </button>
          </div>
        </header>

        {/* Lista de Mensagens */}
        <div className="flex-1 overflow-y-auto px-4 py-6 sm:px-8">
          <div className="mx-auto max-w-4xl space-y-5">
            {messages.map((message, index) => (
              <div
                key={index}
                className={`flex ${
                  message.role === "user" ? "justify-end" : "justify-start"
                }`}
              >
                <div
                  className={`max-w-[85%] rounded-2xl p-4 leading-7 shadow-sm ${
                    message.role === "user"
                      ? "bg-blue-600 text-white whitespace-pre-wrap"
                      : "border border-slate-800/80 bg-[#111b2e] text-slate-200"
                  }`}
                >
                  {message.role === "assistant" ? (
                    <>
                      {message.content ? (
                        <MarkdownMessage content={message.content} />
                      ) : loading && index === messages.length - 1 ? (
                        <span className="animate-pulse text-slate-400">
                          Pensando...
                        </span>
                      ) : (
                        ""
                      )}

                      {message.content && !loading && (
                        <div className="mt-2.5 flex justify-end border-t border-slate-700/40 pt-1.5">
                          <button
                            type="button"
                            onClick={() => speakText(message.content)}
                            title="Ouvir resposta em português"
                            className="flex items-center gap-1 rounded px-2 py-0.5 text-xs text-slate-400 transition hover:bg-slate-800 hover:text-sky-300"
                          >
                            <span>🔊</span>
                            <span>Ouvir</span>
                          </button>
                        </div>
                      )}
                    </>
                  ) : (
                    message.content
                  )}
                </div>
              </div>
            ))}
            <div ref={messagesEndRef} />
          </div>
        </div>

        {/* ==========================================
            CARD DE APROVAÇÃO HUMANA (TERMINAL)
        ========================================== */}
        {pendingApproval && (
          <div className="border-t border-amber-500/40 bg-amber-950/40 px-4 py-3.5 sm:px-8">
            <div className="mx-auto max-w-4xl rounded-xl border border-amber-500/50 bg-[#0d1626] p-4 shadow-lg">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs font-bold tracking-wide text-amber-300 uppercase">
                  <span>⚠️ Aprovação Necessária — Comando no Terminal</span>
                </div>
                <span className="font-mono text-[11px] text-slate-400">
                  Pasta: {pendingApproval.cwd}
                </span>
              </div>

              <div className="mt-2.5 overflow-x-auto rounded-lg border border-slate-800 bg-[#060b14] px-3 py-2 font-mono text-xs text-emerald-300">
                $ {pendingApproval.command}
              </div>

              <div className="mt-3 flex items-center justify-end gap-2.5">
                <button
                  type="button"
                  onClick={() => handleCommandDecision(false)}
                  disabled={approvalSubmitting}
                  className="rounded-lg border border-rose-500/50 bg-rose-500/15 px-3.5 py-1.5 text-xs font-semibold text-rose-300 transition hover:bg-rose-500/25 disabled:opacity-50"
                >
                  ❌ Recusar
                </button>
                <button
                  type="button"
                  onClick={() => handleCommandDecision(true)}
                  disabled={approvalSubmitting}
                  className="rounded-lg bg-emerald-600 px-4 py-1.5 text-xs font-semibold text-white shadow-sm transition hover:bg-emerald-500 disabled:opacity-50"
                >
                  ✅ Aprovar e Executar
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Barra Inferior de Envio + Anexo + Microfone */}
        <div className="shrink-0 border-t border-slate-800/80 bg-[#09101d]/90 px-4 py-4 sm:px-8">
          <div className="mx-auto max-w-4xl">
            {uploadedDocs.length > 0 && (
              <div className="mb-2.5 flex flex-wrap gap-2">
                {uploadedDocs.map((docName, idx) => (
                  <span
                    key={idx}
                    className="inline-flex items-center gap-1.5 rounded-full border border-sky-500/30 bg-sky-500/10 px-3 py-1 text-xs text-sky-300"
                  >
                    <span>📄</span>
                    <span className="max-w-[220px] truncate">{docName}</span>
                    <span className="text-emerald-400">✓</span>
                  </span>
                ))}
              </div>
            )}

            <form onSubmit={sendMessage} className="flex items-end gap-2.5">
              <input
                type="file"
                ref={fileInputRef}
                onChange={handleFileUpload}
                accept=".pdf,.txt,.md,.js,.jsx,.ts,.tsx,.py,.json,.csv"
                className="hidden"
              />

              {/* Botão de Anexo (RAG) */}
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                disabled={uploading || loading || transcribing}
                title="Anexar documento (PDF, TXT, MD, Código) à memória RAG"
                className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl border border-slate-700 bg-slate-800/80 text-slate-300 transition hover:border-sky-500/50 hover:bg-slate-800 hover:text-sky-400 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {uploading ? (
                  <span className="h-5 w-5 animate-spin rounded-full border-2 border-sky-400 border-t-transparent" />
                ) : (
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    fill="none"
                    viewBox="0 0 24 24"
                    strokeWidth={1.8}
                    stroke="currentColor"
                    className="h-5 w-5"
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      d="m18.375 12.739-7.693 7.693a4.5 4.5 0 0 1-6.364-6.364l10.94-10.94A3 3 0 1 1 19.5 7.372L8.552 18.32m.009-.01-.01.01m5.699-9.941-7.81 7.81a1.5 1.5 0 0 0 2.112 2.13"
                    />
                  </svg>
                )}
              </button>

              {/* Campo de Texto */}
              <textarea
                rows={1}
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={handleKeyDown}
                placeholder={
                  uploading
                    ? "Indexando documento na memória local..."
                    : transcribing
                      ? "Transcrevendo sua fala com Whisper..."
                      : isListening
                        ? "Ouvindo... clique no microfone vermelho para enviar"
                        : "Digite sua mensagem ou use o microfone..."
                }
                disabled={loading || uploading || transcribing}
                className="max-h-36 min-h-[48px] flex-1 resize-none rounded-xl border border-slate-700 bg-slate-800/80 px-4 py-3 text-sm text-slate-100 placeholder-slate-400 focus:border-sky-500 focus:outline-none disabled:opacity-60"
              />

              {/* Botão de Microfone (Whisper Local) */}
              <button
                type="button"
                onClick={toggleVoiceInput}
                disabled={loading || uploading || transcribing}
                title={
                  isListening
                    ? "Parar gravação e transcrever"
                    : "Falar com o assistente (Whisper local)"
                }
                className={`flex h-12 w-12 shrink-0 items-center justify-center rounded-xl border transition disabled:cursor-not-allowed disabled:opacity-50 ${
                  isListening
                    ? "animate-pulse border-red-500 bg-red-500/20 text-red-400"
                    : "border-slate-700 bg-slate-800/80 text-slate-300 hover:border-sky-500/50 hover:bg-slate-800 hover:text-sky-400"
                }`}
              >
                {transcribing ? (
                  <span className="h-5 w-5 animate-spin rounded-full border-2 border-sky-400 border-t-transparent" />
                ) : (
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    fill="none"
                    viewBox="0 0 24 24"
                    strokeWidth={1.8}
                    stroke="currentColor"
                    className="h-5 w-5"
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      d="M12 18.75a6 6 0 0 0 6-6v-1.5m-6 7.5a6 6 0 0 1-6-6v-1.5m6 7.5v3.75m-3.75 0h7.5M12 15.75a3 3 0 0 1-3-3V4.5a3 3 0 1 1 6 0v8.25a3 3 0 0 1-3 3Z"
                    />
                  </svg>
                )}
              </button>

              {/* Botão Enviar / Parar */}
              {loading ? (
                <button
                  type="button"
                  onClick={stopGeneration}
                  title="Interromper geração da resposta"
                  className="h-12 shrink-0 rounded-xl bg-rose-600 px-5 text-sm font-medium text-white transition hover:bg-rose-500"
                >
                  Parar
                </button>
              ) : (
                <button
                  type="submit"
                  disabled={uploading || transcribing || !input.trim()}
                  className="h-12 shrink-0 rounded-xl bg-blue-600 px-5 text-sm font-medium text-white transition hover:bg-blue-500 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  Enviar
                </button>
              )}
            </form>

            <p className="mt-2 text-center text-[11px] text-slate-500">
              Executado localmente no seu ASUS V16.
            </p>
          </div>
        </div>
      </main>
    </div>
  );
}
