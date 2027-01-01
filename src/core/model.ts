/** Where a message came from; shown on everything, so two tools are never confused. */
export interface Origin {
  tool: string;
  project?: string;
}

export interface Option {
  value: string;
  label: string;
  description?: string;
  recommended?: boolean;
  /** Choosing it asks once more before anything is sent. */
  danger?: boolean;
}

export interface Question {
  name: string;
  label: string;
  kind: 'one' | 'many' | 'text';
  options?: Option[];
  /** Whether the owner may write their own answer beside the options. A text question always may. */
  writeIn?: boolean;
  required?: boolean;
  /** Used when the owner leaves an optional question alone: option values, or the prefilled text of a text question. */
  default?: string[];
  /** On this source, checkbox defaults are selected until the owner unticks them. */
  keepDefaults?: boolean;
}

/** A button under the card. Pressing it sends every answer with it. */
export interface Action {
  id: string;
  label: string;
  danger?: boolean;
  /** The source handles this opening in its own window, not in Telegram. */
  requiresDesktop?: boolean;
  /** For choices such as "Not now", which a required question must not hold back. */
  skipsRequired?: boolean;
}

export interface Picture {
  /** The body shows it with <img src="nd:name">; pictures no body names are drawn at the end. */
  name: string;
  mime: 'image/png' | 'image/jpeg' | 'image/webp';
  path: string;
  caption?: string;
}

export interface CardSpec {
  origin: Origin;
  title: string;
  /** Untrusted HTML. <nd-question name="x"> places a question where the text needs it. */
  body?: string;
  questions?: Question[];
  actions?: Action[];
  /** A source that supplies its own actions can explicitly omit a submit button. */
  actionless?: boolean;
  /** Confirmation depends on an external owner command, not on collecting a local answer. */
  externalAnswer?: boolean;
  pictures?: Picture[];
}

export interface FileRef {
  /** What the sender called it. The file on disk may carry a shortened form. */
  name: string;
  /** The words the owner sent with this file in particular. */
  caption?: string;
  path: string;
  size: number;
  sha256: string;
}

export interface FieldAnswer {
  values: string[];
  text?: string;
  files?: FileRef[];
  /** The owner left it alone and its default was sent. */
  defaulted?: boolean;
  /** Distinguishes a multi-choice field the owner never touched from one they cleared. */
  untouched?: boolean;
}

export interface Answer {
  action: string;
  fields: Record<string, FieldAnswer>;
  version: number;
  at: number;
}

/** A reply to a card: words for its conversation rather than a pick. */
export interface Reply {
  id: number;
  text: string;
  files: FileRef[];
  at: number;
}

export type CardStatus = 'open' | 'answered' | 'closed';

export interface CardView {
  id: number;
  version: number;
  status: CardStatus;
  spec: CardSpec;
  answer?: Answer;
  replies: Reply[];
  closedNote?: string;
}

export const SEND_ACTION: Action = { id: 'send', label: 'Review and send' };

export function actionsOf(spec: CardSpec): Action[] {
  if (spec.actions?.length) return spec.actions;
  if (spec.actionless) return [];
  return spec.questions?.length ? [SEND_ACTION] : [];
}
