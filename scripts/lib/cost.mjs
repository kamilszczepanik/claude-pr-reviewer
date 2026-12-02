export const usd = (amount) => `${amount.toFixed(2)} USD`;

export const knownCost = (value) => (typeof value === 'number' && value > 0 ? value : null);
