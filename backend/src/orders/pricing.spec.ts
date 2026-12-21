import { paiseToDecimal, priceOrder } from './pricing.js';

describe('priceOrder', () => {
  it('sums price × quantity across items', () => {
    const { totalPaise, items } = priceOrder({
      items: [
        { name: 'Paneer', quantity: 2, price: 250 },
        { name: 'Naan', quantity: 4, price: 30 },
      ],
    });
    expect(totalPaise).toBe(62_000);
    expect(items).toEqual([
      { name: 'Paneer', quantity: 2, price: 250 },
      { name: 'Naan', quantity: 4, price: 30 },
    ]);
  });

  it('does not accumulate floating-point error', () => {
    // 19.99 × 3 is 59.970000000000006 in floating point.
    expect(priceOrder({ items: [{ price: 19.99, quantity: 3 }] }).totalPaise).toBe(5997);
    // 0.1 + 0.2 is 0.30000000000000004.
    expect(priceOrder({ items: [{ price: 0.1 }, { price: 0.2 }] }).totalPaise).toBe(30);
  });

  it('accepts qty as an alias for quantity, and defaults to one', () => {
    expect(priceOrder({ items: [{ price: 100, qty: 3 }] }).totalPaise).toBe(30_000);
    expect(priceOrder({ items: [{ price: 100 }] }).items[0]!.quantity).toBe(1);
    expect(priceOrder({ items: [{ price: 100, quantity: 2, qty: 9 }] }).totalPaise).toBe(20_000);
  });

  it('names unnamed items', () => {
    expect(priceOrder({ items: [{ price: 10 }] }).items[0]!.name).toBe('Item');
  });

  it('prefers the computed total over a client-supplied one', () => {
    expect(priceOrder({ items: [{ price: 100, quantity: 2 }], total: 1 }).totalPaise).toBe(20_000);
  });

  it('falls back to the supplied total when items carry no prices', () => {
    expect(priceOrder({ items: [{ name: 'Mystery' }], total: 450.5 }).totalPaise).toBe(45_050);
    expect(priceOrder({ total: 99 }).totalPaise).toBe(9900);
  });

  it('allows a zero total when there is nothing to price', () => {
    expect(priceOrder({}).totalPaise).toBe(0);
    expect(priceOrder({ items: [] }).items).toEqual([]);
  });

  it('rejects a total that does not fit numeric(10,2)', () => {
    const line = { price: 100_000, quantity: 100 }; // 10,000,000 rupees
    const fits = { items: Array.from({ length: 9 }, () => line) }; // 90,000,000
    const tooBig = { items: Array.from({ length: 11 }, () => line) }; // 110,000,000 > 99,999,999.99
    expect(priceOrder(fits).totalPaise).toBe(9_000_000_000);
    expect(() => priceOrder(tooBig)).toThrow(/Request validation failed/);
  });
});

describe('paiseToDecimal', () => {
  it.each([
    [0, '0.00'],
    [5, '0.05'],
    [5997, '59.97'],
    [62_000, '620.00'],
    [9_999_999_999, '99999999.99'],
  ])('%i paise is %s', (paise, expected) => {
    expect(paiseToDecimal(paise)).toBe(expected);
  });
});
