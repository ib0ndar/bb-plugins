import { z } from 'zod';
export const ICONS = ['Folder','Layers','BookOpen','FlaskConical','Code','Compass','Lightbulb','Box','Briefcase','Calendar','Camera','ChartBar','CircleDollarSign','Cloud','Database','FileText','Flag','Globe','GraduationCap','Heart','Home','Laptop','Leaf','Map','Microscope','Music','Package','Palette','PenTool','Rocket','Search','Server','Settings','Shield','ShoppingBag','Sparkles','Star','Target','Terminal','Users','Wrench'] as const;
export const COLORS = ['stone','teal','indigo','rose','sand','plum','red','green','blue','yellow','orange','cyan'] as const;
export const appearanceSchema = z.object({ version: z.literal(1), icon: z.enum(ICONS), color: z.enum(COLORS) }).strict();
export type Appearance = z.infer<typeof appearanceSchema>;
export const DEFAULT_APPEARANCE: Appearance = { version: 1, icon: 'Folder', color: 'stone' };

export function isEmoji(value: string): boolean {
  return value.length <= 64 && [...new Intl.Segmenter('en', {granularity:'grapheme'}).segment(value)].length === 1
    && (/\p{Extended_Pictographic}/u.test(value) || /^(?:[\u{1F1E6}-\u{1F1FF}]{2}|[0-9#*]\uFE0F?\u20E3)$/u.test(value));
}
export const visualSchema = z.discriminatedUnion('kind', [
  z.object({kind:z.literal('default')}).strict(),
  z.object({kind:z.literal('icon'),icon:z.enum(ICONS)}).strict(),
  z.object({kind:z.literal('emoji'),emoji:z.string().refine(isEmoji,'Choose one emoji.')}).strict(),
  z.object({kind:z.literal('image'),data:z.string().max(43714).regex(/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/)}).strict(),
]);
export const entitySchema = z.discriminatedUnion('kind', [
  z.object({kind:z.literal('project'),id:z.string().regex(/^proj_[a-zA-Z0-9]+$/)}).strict(),
  z.object({kind:z.literal('thread'),id:z.string().regex(/^thr_[a-zA-Z0-9]+$/)}).strict(),
]);
export const appearanceValueSchema = z.object({visual:visualSchema,color:z.enum(COLORS).optional(),accent:z.enum(['neutral',...COLORS]).optional()}).strict();
export const appearanceRecordSchema = appearanceValueSchema.extend({version:z.literal(2),revision:z.string().min(1).max(128)}).strict();
export type Entity = z.infer<typeof entitySchema>;
export type Visual = z.infer<typeof visualSchema>;
export type AppearanceValue = z.infer<typeof appearanceValueSchema>;
export type AppearanceRecord = z.infer<typeof appearanceRecordSchema>;
