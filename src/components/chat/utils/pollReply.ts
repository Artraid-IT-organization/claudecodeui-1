import type { ChatMessage } from '../types/types';
import { currentRunTools, type PollQuestion } from './runTools';

export type PollReply = { question: string; answer: string }[];

const heading = 'Ответ на опрос';
const answerPrefix = 'Мой ответ — ';

// The native transcript can round-trip only text. Keep the attribution readable
// in the transcript, queue and clipboard even without the original tool event.
export function formatPollReply(reply: PollReply): string {
  const sections = reply.map(({ question, answer }) => {
    const quote = question.trim().replace(/\r?\n/g, '\n> ');
    const value = answer.trim().replace(/\r?\n/g, '\n  ');
    return `> ${quote}\n\n${answerPrefix}${value}`;
  });
  return [heading, ...sections].join('\n\n');
}

export function pollReplyLabel(reply: PollReply) {
  return heading + ' · ' + reply.map(({ answer }) => answer).join(' · ');
}

export function parsePollReply(content: string): PollReply | null {
  if (!content.startsWith(heading)) return null;
  const normalized = content.replace(/\r\n/g, '\n');
  const [title, ...blocks] = normalized.split('\n\n');
  if (title !== heading || !blocks.length || blocks.length % 2) return null;
  const pairs: PollReply = [];
  for (let i = 0; i < blocks.length; i += 2) {
    if (!blocks[i].startsWith('> ') || !blocks[i + 1].startsWith(answerPrefix)) return null;
    const question = blocks[i].replace(/^> /gm, '');
    const answer = blocks[i + 1].slice(answerPrefix.length).replace(/\n  /g, '\n');
    if (!question.trim() || !answer.trim()) return null;
    pairs.push({ question, answer });
  }
  // An edited reply may contain extra instructions. Never hide them.
  return formatPollReply(pairs) === normalized ? pairs : null;
}

function matchLegacyReply(content: string, questions: PollQuestion[]): PollReply | null {
  const pairs: PollReply = [];
  let rest = content;
  for (const { title, options } of questions) {
    if (!rest.startsWith(title + '\n')) return null;
    rest = rest.slice(title.length + 1);
    const split = rest.indexOf('\n\n');
    const answer = split < 0 ? rest : rest.slice(0, split);
    if (!answer.trim() || (options.length ? !options.includes(answer) : answer.includes('\n'))) return null;
    pairs.push({ question: title, answer });
    rest = split < 0 ? '' : rest.slice(split + 2);
  }
  return rest ? null : pairs;
}

/** Match old replies against the actual preceding poll before grouping the work log. */
export function indexPollReplies(messages: ChatMessage[]) {
  const replies = new Map<ChatMessage, PollReply>();
  messages.forEach((message, index) => {
    if (message.type !== 'user' || message.files?.length || message.images?.length) return;
    const content = message.content;
    if (!content?.includes('\n')) return;
    let reply = parsePollReply(content);
    if (!reply) {
      const { poll } = currentRunTools(messages, index);
      if (poll) reply = matchLegacyReply(content, poll.questions);
    }
    if (reply) replies.set(message, reply);
  });
  return replies;
}
