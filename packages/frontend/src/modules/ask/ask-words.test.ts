import { expect, test } from 'vitest';
import { withoutEmoji } from './ask-words';

test('leaves out emoji, but keeps signs, numbers and code', () => {
  expect(withoutEmoji("Yes, you're up to date. ✅")).toBe("Yes, you're up to date.");
  expect(withoutEmoji('✅ Done\n- 🎉 Jellyfin runs\n- 👨‍👩‍👧 Family 👍🏽!')).toBe('Done\n- Jellyfin runs\n- Family!');
  expect(withoutEmoji('⚠️ Port 8096 © 2026 → 100 % ✓ #1')).toBe('Port 8096 © 2026 → 100 % ✓ #1');
  expect(withoutEmoji('`echo ✅` and ```\n✅\n``` ✅')).toBe('`echo ✅` and ```\n✅\n```');
});
