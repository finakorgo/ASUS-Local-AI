import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import OpenAI from "openai";
import { exec } from "child_process";
import util from "util";
import si from "systeminformation";
import multer from "multer";
import { LocalIndex } from "vectra";
import path from "path";
import fsPromises from "fs/promises";
import os from "os";
import { createRequire } from "module";
import { pipeline } from "@huggingface/transformers";
import pkg from "wavefile";
import { EdgeTTS } from "node-edge-tts";

const { WaveFile } = pkg;
const require = createRequire(import.meta.url);
const pdfModule = require("pdf-parse");

dotenv.config();
const execAsync = util.promisify(exec);

const app = express();
const port = process.env.PORT || 3001;

app.use(
  cors({
    origin: ["http://localhost:5173", "http://127.0.0.1:5173", "http://localhost:5371"],
  }),
);

app.use(express.json({ limit: "2mb" }));

const LM_BASE_URL = (
  process.env.LM_BASE_URL || "http://127.0.0.1:8080/v1"
).replace(/\/+$/, "");
const LM_API_KEY = process.env.LM_API_KEY || "magnitude";
const DEFAULT_CHAT_MODEL = process.env.LM_MODEL || "qwen3-8b";

const ai = new OpenAI({
  baseURL: LM_BASE_URL,
  apiKey: LM_API_KEY,
});

const EMBED_MODEL =
  process.env.LM_EMBED_MODEL || "text-embedding-nomic-embed-text-v1.5";

// ==========================================
// 0. CONFIGURAÇÃO DO RAG LOCAL (VECTRA)
// ==========================================
const index = new LocalIndex(path.join(process.cwd(), "rag_memory"));
const upload = multer({ storage: multer.memoryStorage() });

async function initRAG() {
  if (!(await index.isIndexCreated())) {
    await index.createIndex();
  }
}
initRAG();

/**
 * Retorna a lista agrupada de fontes indexadas no Vectra e a contagem de chunks.
 */
async function getIndexedSourcesSummary() {
  if (!(await index.isIndexCreated())) {
    return { sources: [], totalChunks: 0 };
  }

  const items = await index.listItems();
  const countsBySource = new Map();

  for (const item of items) {
    const source = item.metadata?.source;
    if (!source) continue;
    countsBySource.set(source, (countsBySource.get(source) || 0) + 1);
  }

  const sources = Array.from(countsBySource.entries()).map(
    ([source, chunks]) => ({
      source,
      name: source,
      chunks,
    }),
  );

  return { sources, totalChunks: items.length };
}

/**
 * Remove todos os vetores/chunks associados a uma fonte específica do índice Vectra.
 */
async function removeRagSource(sourceName) {
  if (!(await index.isIndexCreated())) {
    return { removedChunks: 0, found: false };
  }

  const items = await index.listItems();
  const idsToDelete = items
    .filter((item) => item.metadata?.source === sourceName)
    .map((item) => item.id);

  if (idsToDelete.length === 0) {
    return { removedChunks: 0, found: false };
  }

  await index.deleteItems(idsToDelete);
  return { removedChunks: idsToDelete.length, found: true };
}

/**
 * Apaga e recria o índice Vectra, limpando toda a base RAG.
 */
async function clearRagIndex() {
  if (await index.isIndexCreated()) {
    await index.deleteIndex();
  }
  await index.createIndex();
}

let embedder = null;

async function getEmbedding(text) {
  if (!embedder) {
    console.log("Carregando modelo de embeddings multilíngue local...");
    embedder = await pipeline(
      "feature-extraction",
      "Xenova/paraphrase-multilingual-MiniLM-L12-v2",
    );
    console.log("Embeddings locais prontos!");
  }

  const output = await embedder(text, { pooling: "mean", normalize: true });
  return Array.from(output.data);
}

function splitText(text, chunkSize = 900, overlap = 150) {
  const chunks = [];
  for (let i = 0; i < text.length; i += chunkSize - overlap) {
    chunks.push(text.slice(i, i + chunkSize));
  }
  return chunks;
}

async function extractPdfText(buffer) {
  if (typeof pdfModule === "function") {
    const data = await pdfModule(buffer);
    return data.text || "";
  }
  if (pdfModule && typeof pdfModule.PDFParse === "function") {
    const parser = new pdfModule.PDFParse({ data: buffer });
    const result = await parser.getText();
    if (typeof parser.destroy === "function") {
      await parser.destroy();
    }
    return result.text || "";
  }
  throw new Error("Formato da biblioteca pdf-parse não reconhecido.");
}

// ==========================================
// 0.5 CONFIGURAÇÃO DO WHISPER LOCAL (STT)
// ==========================================
let transcriber = null;

async function getWhisper() {
  if (!transcriber) {
    console.log("Carregando modelo Whisper local na memória...");
    transcriber = await pipeline(
      "automatic-speech-recognition",
      "onnx-community/whisper-small",
    );
    console.log("Whisper pronto!");
  }
  return transcriber;
}

// ==========================================
// 1. VARREDURA E EDIÇÃO SEGURA DE PROJETOS
// ==========================================
const IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".next",
  ".vscode",
  ".cursor",
  "__pycache__",
  "rag_memory",
  "coverage",
  "_backups",
]);

const ALLOWED_EXTENSIONS = new Set([
  ".js",
  ".jsx",
  ".ts",
  ".tsx",
  ".py",
  ".html",
  ".css",
  ".json",
  ".md",
  ".sql",
  ".sh",
  ".ps1",
  ".bat",
  ".txt",
]);

const ALLOWED_PROJECT_ROOTS = [
  path.resolve("C:\\ASUS-Local-AI"),
  path.resolve("C:\\Projetos"),
];

function resolveSafeProjectPath(targetPath) {
  if (!targetPath || typeof targetPath !== "string") {
    throw new Error("Caminho de arquivo ou pasta não informado.");
  }

  const trimmed = targetPath.trim();
  const fullPath = path.isAbsolute(trimmed)
    ? path.resolve(trimmed)
    : path.resolve("C:\\ASUS-Local-AI", trimmed);

  const matchedRoot = ALLOWED_PROJECT_ROOTS.find(
    (root) => fullPath === root || fullPath.startsWith(root + path.sep),
  );

  if (!matchedRoot) {
    throw new Error(
      `Acesso negado: "${fullPath}" está fora das pastas permitidas (${ALLOWED_PROJECT_ROOTS.join(", ")}).`,
    );
  }

  return { fullPath, matchedRoot };
}

async function scanProjectFiles(dirPath, baseDir = dirPath) {
  let results = [];
  const entries = await fsPromises.readdir(dirPath, { withFileTypes: true });

  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);

    if (entry.isDirectory()) {
      if (!IGNORED_DIRS.has(entry.name)) {
        const subFiles = await scanProjectFiles(fullPath, baseDir);
        results = results.concat(subFiles);
      }
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (ALLOWED_EXTENSIONS.has(ext) && entry.name !== "package-lock.json") {
        const stats = await fsPromises.stat(fullPath);
        if (stats.size <= 300 * 1024) {
          results.push({
            fullPath,
            relativePath: path.relative(baseDir, fullPath).replace(/\\/g, "/"),
          });
        }
      }
    }
  }
  return results;
}

// ==========================================
// 1.5 APROVAÇÃO HUMANA PARA COMANDOS TERMINAL
// ==========================================
const pendingApprovals = new Map();

const BLOCKED_COMMAND_PATTERNS = [
  /\brm\s+-rf\b/i,
  /\bdel\s+\/[sqf]/i,
  /\brd\s+\/s/i,
  /\brmdir\s+\/s/i,
  /\bformat\s+[a-z]:/i,
  /\bshutdown\b/i,
  /\brestart-computer\b/i,
  /\breg\s+delete\b/i,
  /\bdiskpart\b/i,
  /\bbcdedit\b/i,
];

function isDestructiveCommand(cmd) {
  return BLOCKED_COMMAND_PATTERNS.some((pattern) => pattern.test(cmd));
}

function requestHumanApproval(approvalId, command, cwd, sendEvent) {
  return new Promise((resolve) => {
    const timeout = setTimeout(() => {
      pendingApprovals.delete(approvalId);
      resolve({
        approved: false,
        reason: "Tempo esgotado aguardando aprovação do usuário (60s).",
      });
    }, 60000);

    pendingApprovals.set(approvalId, {
      resolve: (decision) => {
        clearTimeout(timeout);
        pendingApprovals.delete(approvalId);
        resolve(decision);
      },
    });

    if (typeof sendEvent === "function") {
      sendEvent({
        approval_required: {
          id: approvalId,
          command,
          cwd,
        },
      });
    }
  });
}

// ==========================================
// 2. LEITURA DE TELEMETRIA (CPU, RAM, GPU, TEMP)
// ==========================================
async function collectHardwareTelemetry() {
  const [cpu, mem, temp, battery, graphics] = await Promise.all([
    si.currentLoad(),
    si.mem(),
    si.cpuTemperature(),
    si.battery(),
    si.graphics(),
  ]);

  let cpuTemp = temp.main;

  if (!cpuTemp) {
    try {
      const { stdout } = await execAsync(
        `powershell -Command "$t = Get-WmiObject -Namespace root/LibreHardwareMonitor -Class Sensor -ErrorAction SilentlyContinue | Where-Object { $_.SensorType -eq 'Temperature' -and $_.Name -like '*CPU*' } | Select-Object -First 1 -ExpandProperty Value; if (-not $t) { $acpi = Get-WmiObject -Namespace root/wmi -Class MSAcpi_ThermalZoneTemperature -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty CurrentTemperature; if ($acpi) { $t = [math]::Round(($acpi - 2732) / 10, 1) } }; $t"`,
      );
      const parsed = parseFloat(stdout.trim());
      if (!isNaN(parsed) && parsed > 0) {
        cpuTemp = parsed;
      }
    } catch {
      // Ignora erro caso nenhum sensor WMI responda
    }
  }

  const controllers = graphics.controllers || [];
  const dedicatedGpu =
    controllers.find((c) => /nvidia|rtx|gtx|radeon/i.test(c.model || "")) ||
    controllers[0] ||
    null;

  let gpuUsage = dedicatedGpu?.utilizationGpu ?? null;
  let gpuTemp = dedicatedGpu?.temperatureGpu ?? null;
  let gpuVramUsed = dedicatedGpu?.memoryUsed ?? null;
  let gpuVramTotal = dedicatedGpu?.memoryTotal ?? dedicatedGpu?.vram ?? null;

  if (gpuUsage === null || gpuTemp === null) {
    try {
      const { stdout } = await execAsync(
        `nvidia-smi --query-gpu=utilization.gpu,temperature.gpu,memory.used,memory.total --format=csv,noheader,nounits`,
      );
      const parts = stdout
        .trim()
        .split(",")
        .map((s) => parseFloat(s.trim()));
      if (parts.length >= 4 && !isNaN(parts[0])) {
        gpuUsage = parts[0];
        gpuTemp = parts[1];
        gpuVramUsed = parts[2];
        gpuVramTotal = parts[3];
      }
    } catch {
      // Sem GPU NVIDIA ou nvidia-smi indisponível
    }
  }

  const ramUsed = (mem.active / 1024 ** 3).toFixed(1);
  const ramTotal = (mem.total / 1024 ** 3).toFixed(1);
  const ramPercent = Math.round((mem.active / mem.total) * 100);

  return {
    cpu: Math.round(cpu.currentLoad),
    ramUsed,
    ramTotal,
    ramPercent,
    temp: cpuTemp ? Math.round(cpuTemp) : null,
    battery: battery.hasBattery ? battery.percent : 100,
    isCharging: battery.isCharging,
    gpuName: dedicatedGpu?.model
      ? dedicatedGpu.model.replace(/NVIDIA GeForce |AMD Radeon /i, "")
      : "GPU Integrada",
    gpuUsage: gpuUsage !== null ? Math.round(gpuUsage) : null,
    gpuTemp: gpuTemp !== null ? Math.round(gpuTemp) : null,
    gpuVramUsed: gpuVramUsed ? (gpuVramUsed / 1024).toFixed(1) : null,
    gpuVramTotal: gpuVramTotal ? (gpuVramTotal / 1024).toFixed(1) : null,
  };
}

// ==========================================
// 3. DEFINIÇÃO DAS FERRAMENTAS PARA A IA
// ==========================================
const tools = [
  {
    type: "function",
    function: {
      name: "get_system_status",
      description:
        "Obtém o uso atual de CPU, GPU, memória RAM, temperatura e nível de bateria do Asus V16.",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "set_screen_brightness",
      description: "Altera o brilho da tela do notebook (0 a 100).",
      parameters: {
        type: "object",
        properties: {
          level: {
            type: "number",
            description: "Nível de brilho desejado entre 0 e 100.",
          },
        },
        required: ["level"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "set_power_plan",
      description:
        "Altera o plano de energia do Windows (economia, equilibrado ou desempenho).",
      parameters: {
        type: "object",
        properties: {
          mode: {
            type: "string",
            enum: ["economia", "equilibrado", "desempenho"],
            description: "O modo de energia desejado.",
          },
        },
        required: ["mode"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "index_code_project",
      description:
        "Lê e indexa na memória RAG todos os arquivos de código de uma pasta ou repositório local do computador (ex: C:\\ASUS-Local-AI).",
      parameters: {
        type: "object",
        properties: {
          folderPath: {
            type: "string",
            description:
              "O caminho completo da pasta do projeto no Windows (ex: C:\\ASUS-Local-AI).",
          },
        },
        required: ["folderPath"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_indexed_sources",
      description:
        "Lista todos os arquivos, documentos e projetos de código salvos na memória RAG local, ou limpa toda a memória se solicitado pelo usuário.",
      parameters: {
        type: "object",
        properties: {
          clearAll: {
            type: "boolean",
            description:
              "Defina como true apenas se o usuário pedir explicitamente para apagar, limpar ou resetar os arquivos/projetos da memória RAG.",
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_project_files",
      description:
        "Lista todos os arquivos e pastas de um projeto dentro de C:\\ASUS-Local-AI ou C:\\Projetos.",
      parameters: {
        type: "object",
        properties: {
          folderPath: {
            type: "string",
            description:
              "Caminho completo da pasta do projeto (ex: C:\\ASUS-Local-AI ou C:\\Projetos\\meu-app).",
          },
        },
        required: ["folderPath"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_project_file",
      description:
        "Lê o conteúdo completo de um arquivo de código dentro de C:\\ASUS-Local-AI ou C:\\Projetos antes de alterá-lo.",
      parameters: {
        type: "object",
        properties: {
          filePath: {
            type: "string",
            description:
              "Caminho completo ou relativo do arquivo (ex: C:\\ASUS-Local-AI\\client\\src\\App.jsx).",
          },
        },
        required: ["filePath"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write_project_file_with_backup",
      description:
        "Cria automaticamente um backup (.bak) na pasta _backups do projeto e grava o novo conteúdo no arquivo solicitado.",
      parameters: {
        type: "object",
        properties: {
          filePath: {
            type: "string",
            description:
              "Caminho completo ou relativo do arquivo a ser salvo (ex: C:\\ASUS-Local-AI\\client\\src\\App.jsx).",
          },
          newContent: {
            type: "string",
            description: "Conteúdo completo atualizado do arquivo.",
          },
        },
        required: ["filePath", "newContent"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "restore_latest_backup",
      description:
        "Restaura a versão anterior mais recente de um arquivo a partir da pasta _backups caso a última alteração tenha causado problemas.",
      parameters: {
        type: "object",
        properties: {
          filePath: {
            type: "string",
            description:
              "Caminho completo do arquivo que deve ser restaurado a partir do último backup.",
          },
        },
        required: ["filePath"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "run_terminal_command",
      description:
        "Executa um comando no terminal Windows (cmd/PowerShell) dentro de C:\\ASUS-Local-AI ou C:\\Projetos mediante aprovação explícita do usuário na interface.",
      parameters: {
        type: "object",
        properties: {
          command: {
            type: "string",
            description:
              "Comando a ser executado no terminal (ex: node -v, npm install axios, git status).",
          },
          cwd: {
            type: "string",
            description:
              "Diretório onde o comando será executado (deve estar dentro de C:\\ASUS-Local-AI ou C:\\Projetos).",
          },
        },
        required: ["command"],
      },
    },
  },
];

// ==========================================
// 4. EXECUÇÃO REAL NO WINDOWS (ASUS V16)
// ==========================================
async function executeLocalTool(name, args, sendEvent) {
  try {
    if (name === "get_system_status") {
      const stats = await collectHardwareTelemetry();
      return JSON.stringify({
        cpu_uso_percentual: `${stats.cpu}%`,
        ram_usada_gb: stats.ramUsed,
        ram_total_gb: stats.ramTotal,
        cpu_temperatura_c: stats.temp
          ? `${stats.temp}°C`
          : "Sensor indisponível",
        gpu_modelo: stats.gpuName,
        gpu_uso_percentual:
          stats.gpuUsage !== null ? `${stats.gpuUsage}%` : "Indisponível",
        gpu_temperatura_c:
          stats.gpuTemp !== null ? `${stats.gpuTemp}°C` : "Indisponível",
        gpu_vram_gb:
          stats.gpuVramUsed && stats.gpuVramTotal
            ? `${stats.gpuVramUsed} / ${stats.gpuVramTotal} GB`
            : "Indisponível",
        bateria_percentual: `${stats.battery}%`,
        carregando: stats.isCharging,
      });
    }

    if (name === "set_screen_brightness") {
      const level = Math.max(0, Math.min(100, Number(args.level)));
      await execAsync(
        `powershell -Command "(Get-WmiObject -Namespace root/WMI -Class WmiMonitorBrightnessMethods).WmiSetBrightness(1,${level})"`,
      );
      return JSON.stringify({ status: "sucesso", brilho_definido: level });
    }

    if (name === "set_power_plan") {
      const plans = {
        economia: "a1841308-3541-4fab-bc81-f71556f20b4a",
        equilibrado: "381b4222-f694-41f0-9685-ff5bb260df2e",
        desempenho: "8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c",
      };
      const guid = plans[args.mode];
      if (!guid) return JSON.stringify({ erro: "Modo inválido" });

      await execAsync(`powercfg /setactive ${guid}`);
      return JSON.stringify({ status: "sucesso", modo_ativo: args.mode });
    }

    if (name === "index_code_project") {
      const folderPath = args.folderPath?.trim();
      if (!folderPath) {
        return JSON.stringify({ erro: "Caminho da pasta não informado." });
      }

      const stats = await fsPromises.stat(folderPath).catch(() => null);
      if (!stats || !stats.isDirectory()) {
        return JSON.stringify({
          erro: `A pasta '${folderPath}' não foi encontrada no sistema.`,
        });
      }

      const projectName = path.basename(folderPath);
      const files = await scanProjectFiles(folderPath);

      if (files.length === 0) {
        return JSON.stringify({
          erro: "Nenhum arquivo de código compatível encontrado nessa pasta.",
        });
      }

      let totalChunks = 0;

      for (const file of files) {
        const content = await fsPromises.readFile(file.fullPath, "utf-8");
        const chunks = splitText(content, 1000, 200);

        for (const chunk of chunks) {
          if (chunk.trim().length < 20) continue;

          const contextualizedChunk = `Projeto: ${projectName} | Arquivo: ${file.relativePath}\n\n${chunk}`;
          const vector = await getEmbedding(contextualizedChunk);

          await index.insertItem({
            vector,
            metadata: {
              text: contextualizedChunk,
              source: `${projectName}/${file.relativePath}`,
            },
          });
          totalChunks++;
        }
      }

      return JSON.stringify({
        status: "sucesso",
        projeto: projectName,
        arquivos_indexados: files.length,
        blocos_salvos_na_memoria: totalChunks,
      });
    }

    if (name === "list_indexed_sources") {
      if (args.clearAll === true) {
        await clearRagIndex();
        return JSON.stringify({
          status: "sucesso",
          mensagem: "Toda a memória RAG foi limpa com sucesso.",
        });
      }

      const { sources, totalChunks } = await getIndexedSourcesSummary();
      if (sources.length === 0) {
        return JSON.stringify({
          total_arquivos_unicos: 0,
          fontes_indexadas: [],
          mensagem: "A memória RAG está vazia no momento.",
        });
      }

      return JSON.stringify({
        total_arquivos_unicos: sources.length,
        total_blocos_vetoriais: totalChunks,
        fontes_indexadas: sources.map((s) => s.source),
        detalhes: sources,
      });
    }

    if (name === "list_project_files") {
      const { fullPath } = resolveSafeProjectPath(args.folderPath);
      const stats = await fsPromises.stat(fullPath).catch(() => null);
      if (!stats || !stats.isDirectory()) {
        return JSON.stringify({
          erro: `A pasta '${fullPath}' não foi encontrada.`,
        });
      }

      const files = await scanProjectFiles(fullPath);
      return JSON.stringify({
        status: "sucesso",
        pasta: fullPath,
        total_arquivos: files.length,
        arquivos: files.map((f) => f.fullPath),
      });
    }

    if (name === "read_project_file") {
      const { fullPath } = resolveSafeProjectPath(args.filePath);
      const content = await fsPromises.readFile(fullPath, "utf-8");
      return JSON.stringify({
        status: "sucesso",
        arquivo: fullPath,
        linhas: content.split(/\r?\n/).length,
        conteudo: content,
      });
    }

    if (name === "write_project_file_with_backup") {
      const { fullPath, matchedRoot } = resolveSafeProjectPath(args.filePath);
      if (typeof args.newContent !== "string") {
        return JSON.stringify({ erro: "Conteúdo novo inválido ou vazio." });
      }

      const backupDir = path.join(matchedRoot, "_backups");
      await fsPromises.mkdir(backupDir, { recursive: true });

      let backupCreated = null;
      try {
        const oldContent = await fsPromises.readFile(fullPath, "utf-8");
        const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
        const backupName = `${path.basename(fullPath)}.${timestamp}.bak`;
        const backupPath = path.join(backupDir, backupName);
        await fsPromises.writeFile(backupPath, oldContent, "utf-8");
        backupCreated = backupPath;
      } catch {
        // Arquivo ainda não existia, segue sem backup
      }

      await fsPromises.mkdir(path.dirname(fullPath), { recursive: true });
      await fsPromises.writeFile(fullPath, args.newContent, "utf-8");

      return JSON.stringify({
        status: "sucesso",
        arquivo_atualizado: fullPath,
        backup_salvo_em: backupCreated || "Arquivo novo (sem backup prévio)",
      });
    }

    if (name === "restore_latest_backup") {
      const { fullPath, matchedRoot } = resolveSafeProjectPath(args.filePath);
      const backupDir = path.join(matchedRoot, "_backups");
      const baseName = path.basename(fullPath);

      const entries = await fsPromises.readdir(backupDir).catch(() => []);
      const matchingBackups = entries
        .filter((f) => f.startsWith(`${baseName}.`) && f.endsWith(".bak"))
        .sort()
        .reverse();

      if (matchingBackups.length === 0) {
        return JSON.stringify({
          erro: `Nenhum backup encontrado para '${baseName}' em ${backupDir}.`,
        });
      }

      const latestBackupPath = path.join(backupDir, matchingBackups[0]);
      const backupContent = await fsPromises.readFile(
        latestBackupPath,
        "utf-8",
      );
      await fsPromises.writeFile(fullPath, backupContent, "utf-8");

      return JSON.stringify({
        status: "sucesso",
        arquivo_restaurado: fullPath,
        backup_utilizado: latestBackupPath,
      });
    }

    if (name === "run_terminal_command") {
      const command =
        typeof args.command === "string" ? args.command.trim() : "";
      if (!command) {
        return JSON.stringify({ erro: "Comando não informado." });
      }

      if (isDestructiveCommand(command)) {
        return JSON.stringify({
          erro: "Comando bloqueado automaticamente pela política de segurança.",
        });
      }

      const targetCwd = args.cwd ? args.cwd.trim() : "C:\\Projetos";
      const { fullPath: safeCwd } = resolveSafeProjectPath(targetCwd);

      await fsPromises.mkdir(safeCwd, { recursive: true });

      const approvalId = `cmd_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const decision = await requestHumanApproval(
        approvalId,
        command,
        safeCwd,
        sendEvent,
      );

      if (!decision.approved) {
        return JSON.stringify({
          status: "recusado",
          mensagem:
            decision.reason ||
            "O usuário recusou a execução deste comando no terminal.",
        });
      }

      try {
        const { stdout, stderr } = await execAsync(command, {
          cwd: safeCwd,
          timeout: 30000,
          maxBuffer: 1024 * 1024,
        });

        return JSON.stringify({
          status: "sucesso",
          diretorio: safeCwd,
          comando: command,
          stdout: stdout ? stdout.trim() : "",
          stderr: stderr ? stderr.trim() : "",
        });
      } catch (execErr) {
        return JSON.stringify({
          status: "erro_execucao",
          diretorio: safeCwd,
          comando: command,
          codigo_saida: execErr.code ?? 1,
          stdout: execErr.stdout ? execErr.stdout.trim() : "",
          stderr: execErr.stderr ? execErr.stderr.trim() : execErr.message,
        });
      }
    }

    return JSON.stringify({ erro: "Ferramenta desconhecida" });
  } catch (err) {
    return JSON.stringify({ erro: err.message });
  }
}

// ==========================================
// 5. ROTAS DA API
// ==========================================
app.get("/api/health", (req, res) => {
  res.json({
    status: "online",
    model: DEFAULT_CHAT_MODEL,
  });
});

app.post("/api/approve-command", (req, res) => {
  const body = req.body || {};
  const approvalId = body.approvalId || body.id;
  const { approved } = body;
  if (!approvalId || typeof approvalId !== "string") {
    return res.status(400).json({ error: "approvalId não informado." });
  }

  const pending = pendingApprovals.get(approvalId);
  if (!pending) {
    return res
      .status(404)
      .json({ error: "Solicitação de aprovação não encontrada ou expirada." });
  }

  pending.resolve({ approved: Boolean(approved) });
  res.json({ status: "ok", approved: Boolean(approved) });
});

app.get("/api/models", async (req, res) => {
  try {
    const response = await fetch(`${LM_BASE_URL}/models`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${LM_API_KEY}`,
      },
      signal: AbortSignal.timeout(5000),
    });

    if (!response.ok) {
      return res.status(502).json({
        error: `LM Studio respondeu com status ${response.status} ao listar modelos.`,
        offline: false,
        models: [],
      });
    }

    const payload = await response.json();
    const rawModels = Array.isArray(payload?.data) ? payload.data : [];
    const models = rawModels
      .filter((item) => item && typeof item.id === "string" && item.id.trim())
      .map((item) => ({
        id: item.id.trim(),
        object: item.object || "model",
        owned_by: item.owned_by || "lm-studio",
        isEmbedding:
          item.id.trim() === EMBED_MODEL || /embed/i.test(item.id.trim()),
      }))
      .sort((a, b) => Number(a.isEmbedding) - Number(b.isEmbedding));

    res.json({
      online: true,
      defaultModel: DEFAULT_CHAT_MODEL,
      models,
    });
  } catch (error) {
    console.error("Erro ao consultar modelos no LM Studio:", error.message);
    const isTimeout =
      error?.name === "TimeoutError" || error?.name === "AbortError";
    res.status(503).json({
      error: isTimeout
        ? "Tempo limite esgotado ao conectar com o LM Studio. Verifique se o servidor local está ativo."
        : "LM Studio está offline ou inacessível. Inicie o servidor local do LM Studio na porta 1234.",
      offline: true,
      models: [],
    });
  }
});

app.get("/api/stats", async (req, res) => {
  try {
    const telemetry = await collectHardwareTelemetry();
    res.json(telemetry);
  } catch (error) {
    console.error("Erro ao coletar telemetria:", error);
    res.status(500).json({ error: "Erro ao ler sensores do sistema." });
  }
});

// Upload de arquivos para o RAG
app.post("/api/upload", upload.single("file"), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: "Nenhum arquivo enviado." });
    }

    await initRAG();

    let rawText = "";
    const isPdf =
      req.file.mimetype === "application/pdf" ||
      req.file.originalname.toLowerCase().endsWith(".pdf");

    if (isPdf) {
      rawText = await extractPdfText(req.file.buffer);
    } else {
      rawText = req.file.buffer.toString("utf-8");
    }

    if (!rawText.trim()) {
      return res.status(400).json({
        error: "Não foi possível extrair texto legível deste arquivo.",
      });
    }

    const chunks = splitText(rawText);
    let indexedCount = 0;

    for (const chunk of chunks) {
      if (chunk.trim().length < 20) continue;
      const contextualizedChunk = `Documento: ${req.file.originalname}\n\n${chunk}`;
      const vector = await getEmbedding(contextualizedChunk);
      await index.insertItem({
        vector,
        metadata: {
          text: contextualizedChunk,
          source: req.file.originalname,
        },
      });
      indexedCount++;
    }

    const { sources, totalChunks } = await getIndexedSourcesSummary();

    res.json({
      status: "sucesso",
      arquivo: req.file.originalname,
      blocos_indexados: indexedCount,
      totalSources: sources.length,
      totalChunks,
      sources,
    });
  } catch (error) {
    console.error("Erro ao indexar arquivo:", error);
    res.status(500).json({ error: "Falha ao processar documento no RAG." });
  }
});

// Gerenciamento da Base de Conhecimento (RAG)
app.get("/api/rag/sources", async (req, res) => {
  try {
    await initRAG();
    const { sources, totalChunks } = await getIndexedSourcesSummary();
    res.json({
      totalSources: sources.length,
      totalChunks,
      sources,
    });
  } catch (error) {
    console.error("Erro ao listar fontes RAG:", error);
    res
      .status(500)
      .json({ error: "Falha ao listar documentos indexados no RAG." });
  }
});

async function handleDeleteRagSource(req, res) {
  try {
    const rawSource =
      req.params.source ?? req.query.source ?? req.body?.source ?? "";
    const targetSource = typeof rawSource === "string" ? rawSource : "";

    if (!targetSource.trim()) {
      return res
        .status(400)
        .json({ error: "Nome do documento não informado." });
    }

    await initRAG();
    const { removedChunks, found } = await removeRagSource(targetSource);

    if (!found) {
      return res.status(404).json({
        error: "Documento não encontrado no índice RAG.",
        source: targetSource,
      });
    }

    const { sources, totalChunks } = await getIndexedSourcesSummary();
    res.json({
      status: "sucesso",
      source: targetSource,
      removedChunks,
      totalSources: sources.length,
      totalChunks,
      sources,
    });
  } catch (error) {
    console.error("Erro ao remover fonte do RAG:", error);
    res
      .status(500)
      .json({ error: "Falha ao remover documento do índice RAG." });
  }
}

app.delete("/api/rag/sources/:source", handleDeleteRagSource);
app.delete("/api/rag/sources", handleDeleteRagSource);

app.delete("/api/rag/clear", async (req, res) => {
  try {
    await clearRagIndex();
    res.json({
      status: "sucesso",
      mensagem: "Toda a base RAG foi limpa com sucesso.",
      totalSources: 0,
      totalChunks: 0,
      sources: [],
    });
  } catch (error) {
    console.error("Erro ao limpar base RAG:", error);
    res.status(500).json({ error: "Falha ao limpar a base RAG." });
  }
});

// Transcrição de voz local via Whisper
app.post("/api/transcribe", upload.single("audio"), async (req, res) => {
  const tempInput = path.join(os.tmpdir(), `voice_${Date.now()}.webm`);
  const tempWav = path.join(os.tmpdir(), `voice_${Date.now()}.wav`);

  try {
    if (!req.file) {
      return res.status(400).json({ error: "Nenhum áudio enviado." });
    }

    await fsPromises.writeFile(tempInput, req.file.buffer);

    await execAsync(
      `ffmpeg -y -i "${tempInput}" -ar 16000 -ac 1 -c:a pcm_s16le "${tempWav}"`,
    );

    const wavBuffer = await fsPromises.readFile(tempWav);
    const wav = new WaveFile(wavBuffer);
    wav.toBitDepth("32f");
    wav.toSampleRate(16000);
    let audioData = wav.getSamples();
    if (Array.isArray(audioData)) {
      audioData = audioData[0];
    }

    const whisper = await getWhisper();
    const output = await whisper(audioData, {
      language: "portuguese",
      task: "transcribe",
    });

    res.json({ text: output.text.trim() });
  } catch (error) {
    console.error("Erro na transcrição Whisper:", error);
    res.status(500).json({
      error: "Falha ao transcrever áudio. Verifique se o FFmpeg está no PATH.",
    });
  } finally {
    await fsPromises.unlink(tempInput).catch(() => {});
    await fsPromises.unlink(tempWav).catch(() => {});
  }
});

// ==========================================
// SÍNTESE DE VOZ NEURAL (EDGE-TTS)
// Vozes pt-BR disponíveis:
// - "pt-BR-AntonioNeural" (Masculina natural)
// - "pt-BR-FranciscaNeural" (Feminina natural)
// - "pt-BR-ThalitaNeural" (Feminina jovem)
// ==========================================
const TTS_VOICE = process.env.TTS_VOICE || "pt-BR-AntonioNeural";
let activeTtsTempFile = null;

async function stopActiveTts() {
  await execAsync(
    `powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='powershell.exe'\" | Where-Object { $_.CommandLine -like '*MediaPlayer*' -or $_.CommandLine -like '*SpeechSynthesizer*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }"`,
  ).catch(() => {});

  if (activeTtsTempFile) {
    await fsPromises.unlink(activeTtsTempFile).catch(() => {});
    activeTtsTempFile = null;
  }
}

app.post("/api/speak", async (req, res) => {
  try {
    const { text, voice } = req.body;
    if (!text || typeof text !== "string") {
      return res.status(400).json({ error: "Texto não informado." });
    }

    const cleanText = text
      .replace(/\*\[Executando:.*?\]\*/g, "")
      .replace(/```[\s\S]*?```/g, "bloco de código omitido.")
      .replace(/[*#_`~>-]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 3000);

    if (!cleanText) {
      return res.json({ status: "vazio" });
    }

    await stopActiveTts();

    const selectedVoice =
      typeof voice === "string" && voice.trim() ? voice.trim() : TTS_VOICE;
    const tempMp3 = path.join(os.tmpdir(), `asus_tts_${Date.now()}.mp3`);
    activeTtsTempFile = tempMp3;

    const tts = new EdgeTTS({
      voice: selectedVoice,
      lang: "pt-BR",
      outputFormat: "audio-24khz-48kbitrate-mono-mp3",
      rate: "+5%",
    });

    await tts.ttsPromise(cleanText, tempMp3);

    const psPlayScript = `
      Add-Type -AssemblyName presentationCore
      $player = New-Object System.Windows.Media.MediaPlayer
      $player.Open([Uri]'${tempMp3.replace(/'/g, "''")}')
      $player.Play()
      Start-Sleep -Milliseconds 300
      while ($player.Position -lt $player.NaturalDuration.TimeSpan -and $player.NaturalDuration.HasTimeSpan) {
        Start-Sleep -Milliseconds 200
      }
      $player.Close()
      Remove-Item -LiteralPath '${tempMp3.replace(/'/g, "''")}' -Force -ErrorAction SilentlyContinue
    `;

    const encodedCommand = Buffer.from(psPlayScript, "utf16le").toString("base64");
    exec(`powershell -NoProfile -STA -EncodedCommand ${encodedCommand}`);

    res.json({ status: "falando", voice: selectedVoice });
  } catch (error) {
    console.error("Erro no Edge-TTS:", error);
    res.status(500).json({ error: "Falha ao sintetizar voz neural." });
  }
});

app.post("/api/stop-speak", async (req, res) => {
  await stopActiveTts();
  res.json({ status: "parado" });
});

const DEFAULT_SYSTEM_PROMPT = `Você é o ASUS Local AI, um assistente integrado ao notebook Asus V16 do usuário.
Responda de forma clara, organizada e direta em português brasileiro.`;

const TOOLS_SYSTEM_INSTRUCTIONS = `Você possui ferramentas reais no sistema local:
- Verificar status de CPU, GPU, RAM, temperatura e bateria (get_system_status)
- Alterar o brilho da tela (set_screen_brightness)
- Alterar o plano de energia (set_power_plan)
- Indexar pastas de projetos de código locais (index_code_project)
- Listar ou limpar os arquivos e projetos salvos na memória RAG (list_indexed_sources)
- Listar arquivos de projetos em C:\\ASUS-Local-AI ou C:\\Projetos (list_project_files)
- Ler o conteúdo de arquivos de código locais (read_project_file)
- Editar e salvar arquivos de projeto criando backup automático em _backups (write_project_file_with_backup)
- Restaurar o último backup de um arquivo caso necessário (restore_latest_backup)
- Executar comandos no terminal Windows dentro de C:\\ASUS-Local-AI ou C:\\Projetos mediante aprovação do usuário (run_terminal_command)

IMPORTANTE SOBRE DOCUMENTOS ANEXADOS NA MEMÓRIA RAG:
Quando houver uma seção "DOCUMENTOS E CÓDIGOS DE REFERÊNCIA DO USUÁRIO (JÁ CARREGADOS NA MEMÓRIA RAG)" abaixo, o conteúdo completo ou relevante dos PDFs e arquivos enviados pelo usuário no chat JÁ ESTÁ PRESENTE AQUI NO SEU CONTEXTO. Use diretamente esse texto para traduzir, resumir ou responder, sem pedir o caminho do arquivo e sem procurar nas pastas locais.`;

// Rota principal de Chat com RAG + Tool Calling + Streaming (SSE)
async function handleChatStream(req, res) {
  const controller = new AbortController();

  res.on("close", () => {
    if (!res.writableEnded) {
      controller.abort();
    }
  });

  try {
    const { messages, model, systemPrompt } = req.body;
    const selectedModel =
      typeof model === "string" && model.trim().length > 0
        ? model.trim()
        : DEFAULT_CHAT_MODEL;

    if (!Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({ error: "Envie pelo menos uma mensagem." });
    }

    const safeMessages = messages
      .filter(
        (item) =>
          ["user", "assistant"].includes(item.role) &&
          typeof item.content === "string",
      )
      .slice(-20)
      .map((item) => ({
        role: item.role,
        content: item.content.slice(0, 12000),
      }));

    if (!safeMessages.length) {
      return res.status(400).json({ error: "Nenhuma mensagem válida." });
    }

    const lastUserMessage =
      safeMessages[safeMessages.length - 1]?.content || "";
    let ragContext = "";

    try {
      await initRAG();
      const items = await index.listItems();
      if (items.length > 0) {
        let relevantDocs = [];
        if (items.length <= 20) {
          relevantDocs = items;
        } else {
          const queryVector = await getEmbedding(lastUserMessage);
          const results = await index.queryItems(queryVector, 10);
          relevantDocs = results
            .filter((r) => r.score > 0.2)
            .map((r) => r.item);
          if (relevantDocs.length === 0) {
            relevantDocs = items.slice(0, 10);
          }
        }

        if (relevantDocs.length > 0) {
          ragContext =
            "\n\n=== DOCUMENTOS E CÓDIGOS DE REFERÊNCIA DO USUÁRIO (JÁ CARREGADOS NA MEMÓRIA RAG) ===\n" +
            relevantDocs
              .map(
                (item) =>
                  `[Fonte: ${item.metadata.source}]\n${item.metadata.text}`,
              )
              .join("\n---\n");
        }
      }
    } catch (err) {
      console.log("Consulta RAG ignorada:", err.message);
    }

    const baseSystemPrompt =
      typeof systemPrompt === "string" && systemPrompt.trim().length > 0
        ? systemPrompt.trim().slice(0, 4000)
        : DEFAULT_SYSTEM_PROMPT;

    const conversation = [
      {
        role: "system",
        content: `${baseSystemPrompt}\n\n${TOOLS_SYSTEM_INSTRUCTIONS}${ragContext}`,
      },
      ...safeMessages,
    ];

    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders();

    const writeEvent = (payload) => {
      if (!controller.signal.aborted && !res.writableEnded) {
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      }
    };

    const writeToken = (token) => {
      writeEvent({ token });
    };

    let needsMoreToolTurns = true;
    let maxTurns = 5;

    while (
      needsMoreToolTurns &&
      maxTurns > 0 &&
      !controller.signal.aborted &&
      !res.writableEnded
    ) {
      maxTurns--;
      needsMoreToolTurns = false;

      const streamResponse = await ai.chat.completions.create(
        {
          model: selectedModel,
          messages: conversation,
          tools: tools,
          tool_choice: "auto",
          temperature: 0.4,
          stream: true,
        },
        { signal: controller.signal },
      );

      let assistantContent = "";
      const toolCallsMap = new Map();

      for await (const chunk of streamResponse) {
        if (controller.signal.aborted || res.writableEnded) break;

        const delta = chunk.choices?.[0]?.delta;
        if (!delta) continue;

        if (typeof delta.content === "string" && delta.content.length > 0) {
          assistantContent += delta.content;
          writeToken(delta.content);
        }

        if (Array.isArray(delta.tool_calls)) {
          for (const tc of delta.tool_calls) {
            const idx = tc.index ?? 0;
            if (!toolCallsMap.has(idx)) {
              toolCallsMap.set(idx, {
                id: tc.id || `call_${idx}_${Date.now()}`,
                type: "function",
                function: {
                  name: "",
                  arguments: "",
                },
              });
            }

            const entry = toolCallsMap.get(idx);
            if (tc.id) entry.id = tc.id;
            if (tc.function?.name) entry.function.name += tc.function.name;
            if (tc.function?.arguments) {
              entry.function.arguments += tc.function.arguments;
            }
          }
        }
      }

      const toolCalls = Array.from(toolCallsMap.entries())
        .sort((a, b) => a[0] - b[0])
        .map(([, tc]) => tc)
        .filter((tc) => tc.function.name);

      if (
        toolCalls.length > 0 &&
        !controller.signal.aborted &&
        !res.writableEnded
      ) {
        conversation.push({
          role: "assistant",
          content: assistantContent || null,
          tool_calls: toolCalls,
        });

        let needsLeadingBreak = Boolean(
          assistantContent && !assistantContent.endsWith("\n"),
        );

        for (const toolCall of toolCalls) {
          if (controller.signal.aborted || res.writableEnded) break;

          const fnName = toolCall.function.name;
          let fnArgs = {};
          try {
            fnArgs = JSON.parse(toolCall.function.arguments || "{}");
          } catch {
            fnArgs = {};
          }

          const prefix = needsLeadingBreak ? "\n\n" : "";
          needsLeadingBreak = false;
          writeToken(`${prefix}*[Executando: ${fnName}...]*\n\n`);

          const toolResult = await executeLocalTool(fnName, fnArgs, writeEvent);

          conversation.push({
            role: "tool",
            tool_call_id: toolCall.id,
            content: toolResult,
          });
        }

        needsMoreToolTurns = true;
      }
    }

    if (!controller.signal.aborted && !res.writableEnded) {
      res.write("data: [DONE]\n\n");
      res.end();
    }
  } catch (error) {
    if (controller.signal.aborted || error?.name === "AbortError") {
      if (!res.writableEnded) {
        res.end();
      }
      return;
    }

    console.error("Erro no LM Studio:", error);

    if (res.headersSent) {
      if (!res.writableEnded) {
        res.write(
          `data: ${JSON.stringify({
            error: "Falha ao processar comando no modelo local.",
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
      }
    } else {
      res.status(500).json({
        error: "Não foi possível consultar o LM Studio.",
      });
    }
  }
}

app.post("/api/chat", handleChatStream);
app.post("/api/chat/stream", handleChatStream);

app.listen(port, "127.0.0.1", () => {
  console.log("================================");
  console.log(" ASUS LOCAL AI - SERVER ONLINE");
  console.log(` http://127.0.0.1:${port}`);
  console.log("================================");
});
