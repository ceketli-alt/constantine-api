/** footerFor — 'dil-en' etiketli lead İngilizce alt bilgi alır, diğer herkes Türkçe (30 Kas 2026). */
import { describe, it, expect } from 'vitest';
import { footerFor } from '../email-send.js';

describe('footerFor', () => {
  it('etiketsiz lead → Türkçe', () => {
    const f = footerFor([]);
    expect(f.text).toContain('Abonelikten çıkmak için: {{unsubscribe_url}}');
    expect(f.html).toContain('buradan');
  });
  it('null / dizi olmayan → Türkçe', () => {
    expect(footerFor(null).text).toContain('Abonelikten');
    expect(footerFor('dil-en').text).toContain('Abonelikten');
  });
  it("'dil-en' → İngilizce, unsubscribe yer tutucusu iki biçimde de var", () => {
    const f = footerFor(['yilbasi-yabanci', 'dil-en']);
    expect(f.text).toContain('To unsubscribe: {{unsubscribe_url}}');
    expect(f.html).toContain('href="{{unsubscribe_url}}"');
    expect(f.text).not.toContain('Abonelik');
    expect(f.html).not.toContain('Abonelik');
  });
});
