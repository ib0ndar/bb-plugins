import { expect, it } from 'vitest';
import { isEmoji, visualSchema } from './appearance-contract';
it.each(['🧚','👨‍👩‍👧‍👦','🇺🇸','1️⃣','👍🏽','❤️'])('accepts one supported emoji %s',value=>expect(isEmoji(value)).toBe(true));
it.each(['A','','hello','😀😀','😀A','1','#'])('refuses arbitrary text %s',value=>expect(visualSchema.safeParse({kind:'emoji',emoji:value}).success).toBe(false));
it('refuses remote images, unknown catalog values and extra metadata',()=>{
 expect(visualSchema.safeParse({kind:'image',data:'https://example.com/a.png'}).success).toBe(false);
 expect(visualSchema.safeParse({kind:'icon',icon:'Unknown'}).success).toBe(false);
 expect(visualSchema.safeParse({kind:'default',original:'bytes'}).success).toBe(false);
});
