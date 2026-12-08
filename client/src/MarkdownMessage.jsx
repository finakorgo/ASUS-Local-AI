import React, { useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

// Subcomponente para o bloco de código com botão de copiar
function CodeBlock({ language, codeText }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(codeText);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (err) {
      console.error("Erro ao copiar código:", err);
    }
  };

  return (
    <div className="my-3 overflow-hidden rounded-lg border border-slate-700/70 bg-[#0b1120]">
      {/* Barra superior do bloco de código */}
      <div className="flex items-center justify-between border-b border-slate-800 bg-slate-900/90 px-3.5 py-1.5 text-xs text-slate-400">
        <span className="font-mono lowercase">{language || "código"}</span>
        <button
          type="button"
          onClick={handleCopy}
          className="flex items-center gap-1.5 rounded px-2 py-0.5 text-slate-300 transition hover:bg-slate-800 hover:text-white"
        >
          {copied ? (
            <>
              <span className="text-emerald-400">✓</span>
              <span className="text-emerald-400">Copiado!</span>
            </>
          ) : (
            <span>Copiar</span>
          )}
        </button>
      </div>

      {/* Área do código */}
      <pre className="overflow-x-auto p-3.5 font-mono text-sm leading-relaxed text-slate-200">
        <code>{codeText}</code>
      </pre>
    </div>
  );
}

export function MarkdownMessage({ content }) {
  return (
    <div className="space-y-2.5 text-[15px] leading-relaxed text-slate-200">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          // Parágrafos
          p: ({ children }) => <p className="last:mb-0">{children}</p>,

          // Negrito e Itálico
          strong: ({ children }) => (
            <strong className="font-semibold text-white">{children}</strong>
          ),
          em: ({ children }) => (
            <em className="italic text-sky-300/90">{children}</em>
          ),

          // Listas
          ul: ({ children }) => (
            <ul className="my-2 ml-5 list-disc space-y-1.5 marker:text-sky-400">
              {children}
            </ul>
          ),
          ol: ({ children }) => (
            <ol className="my-2 ml-5 list-decimal space-y-1.5 marker:text-sky-400">
              {children}
            </ol>
          ),
          li: ({ children }) => <li className="pl-1">{children}</li>,

          // Títulos
          h1: ({ children }) => (
            <h1 className="mt-4 mb-2 text-lg font-bold text-white">
              {children}
            </h1>
          ),
          h2: ({ children }) => (
            <h2 className="mt-3 mb-1.5 text-base font-bold text-white">
              {children}
            </h2>
          ),
          h3: ({ children }) => (
            <h3 className="mt-2.5 mb-1 text-sm font-bold text-slate-100">
              {children}
            </h3>
          ),

          // Linha divisória (---)
          hr: () => <hr className="my-3 border-slate-700/60" />,

          // Blocos de código e código inline
          code({ inline, className, children, ...props }) {
            const match = /language-(\w+)/.exec(className || "");
            const codeString = String(children).replace(/\n\$/, "");

            if (!inline && match) {
              return <CodeBlock language={match[1]} codeText={codeString} />;
            }

            // Bloco de código sem linguagem definida (ex: ``` sem nome)
            if (!inline && codeString.includes("\n")) {
              return <CodeBlock language="texto" codeText={codeString} />;
            }

            // Código inline (ex: `npm run dev`)
            return (
              <code
                className="rounded bg-slate-800/90 px-1.5 py-0.5 font-mono text-[13px] text-sky-300 border border-slate-700/50"
                {...props}
              >
                {children}
              </code>
            );
          },
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}
