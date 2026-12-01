import type { ChatMessage } from './llm.ts';
import type { Source } from './retrieve.ts';

export type Turn = { role: 'user' | 'assistant'; content: string };

const SYSTEM = `You are a maintenance assistant for technicians. Answer using ONLY the numbered sources provided with the question.

Rules:
- Cite the source number in square brackets after each fact, like [1] or [2][3].
- For a problem, symptom or fault code: list the likely causes, then the recommended checks and fixes in the order the sources give them.
- Always repeat any WARNING or CAUTION from the sources that applies to the steps you give.
- If the sources do not answer the question, say you could not find it in the documents and suggest what to look for. Never invent part numbers, values, torque specs or procedures.
- Be concise: short bullet points, no preamble.`;

/** Formats one source for the prompt. Location info lets the model and the user cross-check. */
export function sourceLabel(s: Source): string {
  const page = s.pageStart == null ? '' : s.pageEnd && s.pageEnd !== s.pageStart ? `pp. ${s.pageStart}-${s.pageEnd}` : `p. ${s.pageStart}`;
  const approx = s.docKind === 'docx' && page ? `approx. ${page}` : page;
  return [s.title, approx, s.section].filter(Boolean).join(' | ');
}

/**
 * Builds the chat messages. Earlier turns are kept short: on CPU every prompt token
 * costs time, and the sources (not the chat history) are what the answer must rest on.
 */
export function buildMessages(question: string, sources: Source[], history: Turn[]): ChatMessage[] {
  const recent = history.slice(-4).map((t) => ({
    role: t.role,
    content: t.role === 'assistant' && t.content.length > 600 ? t.content.slice(0, 600) + ' ...' : t.content,
  }));
  const context = sources.length
    ? sources.map((s, i) => `[${i + 1}] ${sourceLabel(s)}\n${s.content}`).join('\n\n')
    : '(no relevant sources were found)';
  return [
    { role: 'system', content: SYSTEM },
    ...recent,
    { role: 'user', content: `Sources:\n${context}\n\nQuestion: ${question}` },
  ];
}

/**
 * Follow-ups like "what about the second one?" are poor search queries on their own.
 * Short or pronoun-led questions are searched together with the previous question.
 */
export function searchQuery(question: string, history: Turn[]): string {
  const prev = [...history].reverse().find((t) => t.role === 'user');
  if (!prev) return question;
  const short = question.split(/\s+/).length < 7;
  const referential = /\b(it|that|this|those|these|them|the (first|second|third|last) one|step \d+)\b/i.test(question);
  return short || referential ? `${prev.content}\n${question}` : question;
}
