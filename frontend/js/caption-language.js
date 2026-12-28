/**
 * Caption Language — which language a viewer reads captions in.
 *
 * Captions follow the viewer, not the presenter: the language they last
 * picked, or else the one their browser is set to. 'original' means
 * untranslated, for browsers set to a language we don't offer.
 */
const CaptionLanguage = (() => {
  const SUPPORTED = ['en', 'es', 'fr', 'de', 'pt', 'ja', 'ko', 'zh'];
  const STORAGE_KEY = 'vmup_caption_language';

  /** @returns {string} A supported language code, or 'original'. */
  function preferred() {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved === 'original' || SUPPORTED.includes(saved)) return saved;
    } catch (e) { /* storage blocked: use the browser's language */ }

    const wanted = (navigator.languages || [navigator.language || ''])
      .map((tag) => tag.toLowerCase().split('-')[0]);
    return wanted.find((code) => SUPPORTED.includes(code)) || 'original';
  }

  /** Keep a viewer's own choice for next time. */
  function remember(code) {
    try {
      localStorage.setItem(STORAGE_KEY, code);
    } catch (e) { /* storage blocked: the choice lasts for this session */ }
  }

  return { preferred, remember };
})();
