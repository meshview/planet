/* Translate application copy only, as Meshview does. Node names, instance
   data and anything else from the meshes never enter this lookup. The page
   carries its catalog in window.meshTranslations. */
(() => {
    const catalog = window.meshTranslations || {};
    const language = window.meshLanguage || 'en';
    // What dates and numbers are written in. Chrome has no Galician, and would
    // write them in the system's language: Spanish has the same order and
    // separators, and `named` puts the months and days in Galician.
    // Portuguese alone is Brazil's to a browser.
    const FORMATS = {gl: ['gl', 'es'], pt: ['pt-PT', 'pt']};
    const formats = () => Intl.DateTimeFormat.supportedLocalesOf(FORMATS[language] || [language])[0] || 'en';
    const GALICIAN = {
        lunes:'luns', miércoles:'mércores', jueves:'xoves', viernes:'venres', mié:'mér', jue:'xov', vie:'ven',
        enero:'xaneiro', febrero:'febreiro', mayo:'maio', junio:'xuño', julio:'xullo', septiembre:'setembro',
        octubre:'outubro', noviembre:'novembro', diciembre:'decembro',
        ene:'xan', may:'mai', jun:'xuñ', jul:'xul', sept:'set', oct:'out', dic:'dec',
        hace:'hai', ayer:'onte', anteayer:'antonte', año:'ano', años:'anos'
    };
    // A written date or time ago, with its words in the page's language.
    function named(date) {
        if (language !== 'gl' || formats() !== 'es') return date;
        return date.replace(/\p{L}+/gu, word => Object.hasOwn(GALICIAN, word) ? GALICIAN[word] : word);
    }
    function t(source, values = {}) {
        const text = Object.hasOwn(catalog, source) && typeof catalog[source] === 'string'
            ? catalog[source] : source;
        return text.replace(/\{(\w+)\}/g, (match, key) =>
            Object.hasOwn(values, key) ? String(values[key]) : match);
    }
    function h(source, values = {}) {
        return escapeHtml(t(source, values));
    }
    function escapeHtml(value) {
        return String(value ?? '').replace(/[&<>"']/g, char => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
        }[char]));
    }
    window.escapeHtml = escapeHtml;
    window.MeshI18n = {t, h, named, get language() { return language; }, get locale() { return formats(); }};
})();
