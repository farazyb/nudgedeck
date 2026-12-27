/* The words the four tools take. Their descriptions are what an agent reads to use them well. */
import { z } from 'zod';

const option = z.union([
  z.string().min(1),
  z.object({
    label: z.string().min(1).describe('What the person reads and, when picked, what you get back'),
    description: z.string().optional(),
    recommended: z.boolean().optional(),
    danger: z.boolean().optional().describe('Ask the person once more before this is sent'),
  }),
]);

const choices = {
  options: z.array(option).max(30).optional().describe('Choices to pick from. Leave out to ask for written words.'),
  multiple: z.boolean().optional().describe('Let the person pick any number of the options'),
  allow_write_in: z.boolean().optional().describe('Let the person write their own answer beside the options (default true)'),
  default: z
    .union([z.string(), z.array(z.string())])
    .optional()
    .describe('Used when the person leaves the question alone, which makes it optional: option labels, or text. One, unless multiple.'),
};

const question = z.object({
  name: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/).optional().describe('The key of this answer in the result'),
  question: z.string().min(1),
  required: z.boolean().optional().describe('Default true, or false when there is a default'),
  ...choices,
});

const project = z.string().min(1).max(60).describe('The project or folder you are working in; shown with the message');
const wait = z.number().min(0).max(600).optional().describe('How long to wait for an answer before returning the question number (default 45)');
const questionId = z.number().int().positive();

export const askShape = z.object({
  title: z.string().min(1).max(200).describe('The question in one line'),
  project,
  body: z.string().max(100_000).optional().describe('Background in Markdown or HTML: tables, lists, inline SVG drawings, <details>. Put <nd-question name="..."></nd-question> where a question belongs.'),
  ...choices,
  questions: z.array(question).min(1).max(10).optional().describe('Several questions on one card, instead of options'),
  actions: z
    .array(z.object({ label: z.string().min(1).max(60), danger: z.boolean().optional() }))
    .min(1)
    .max(5)
    .optional()
    .describe('Buttons under the card that send the answer, such as Approve and Not now. Default: Review and send.'),
  pictures: z
    .array(z.object({ path: z.string(), caption: z.string().optional(), name: z.string().optional().describe('Use <img src="nd:name"> in the body to place it') }))
    .max(10)
    .optional()
    .describe('PNG, JPEG or WebP files on this computer'),
  wait_seconds: wait,
});

export const collectShape = z.object({ question_id: questionId, wait_seconds: wait });

export const tellShape = z.object({
  message: z.string().min(1).max(20_000),
  project,
  title: z.string().max(100).optional(),
  question_id: questionId.optional().describe('Puts the message under that question'),
});

export const sendFileShape = z.object({
  paths: z.array(z.string().min(1)).min(1).max(20).describe('Files on this computer; sent unchanged, up to 50 MB each'),
  project,
  caption: z.string().max(4000).optional(),
  question_id: questionId.optional().describe('Puts the files under that question'),
});

export type AskInput = z.infer<typeof askShape>;
export type CollectInput = z.infer<typeof collectShape>;
export type TellInput = z.infer<typeof tellShape>;
export type SendFileInput = z.infer<typeof sendFileShape>;

export const INPUTS = { ask: askShape, collect: collectShape, tell: tellShape, send_file: sendFileShape };
export type Operation = keyof typeof INPUTS;
