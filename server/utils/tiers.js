// Names people see for the three finish packages. The stored keys stay Basic / Standard / Premium
// so existing quotes, prices, recipes and signed records keep working; only the words shown change.
const TIER_LABEL = { Basic: 'Essential', Standard: 'Premium', Premium: 'Luxe' };
const tierLabel = t => TIER_LABEL[t] || t;
module.exports = { TIER_LABEL, tierLabel };
