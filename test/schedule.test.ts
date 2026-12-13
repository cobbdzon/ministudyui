import { afterAll, beforeEach, describe, expect, it } from 'bun:test';
import * as store from '../src/boxes/store/index.js';
import * as library from '../src/boxes/library/index.js';
import * as study from '../src/boxes/study/index.js';
import * as vault from '../src/boxes/vault/index.js';
import type { CardStateRow } from '../shared/types.js';

let deckId: number;
let cardIds: number[];

function state(id: number): CardStateRow {
  const row = store.get<CardStateRow>('SELECT * FROM card_state WHERE card_id=?', [id]);
  if (!row) throw new Error('missing card state');
  return row;
}

beforeEach(() => {
  store.close();
  store.open(':memory:');
  store.migrate();
  const deck = library.deckCreate({ name: 'Scheduling' });
  deckId = deck.id;
  cardIds = library.cardAdd({
    deck: deckId,
    cards: [
      { front: 'one', back: 'ONE', tags: [], source: 'user' },
      { front: 'two', back: 'TWO', tags: [], source: 'user' },
    ],
  }).card_ids;
});

afterAll(() => store.close());

describe('card scheduling overrides', () => {
  it('creates the ignored column with a default of 0', () => {
    expect(state(cardIds[0]).ignored).toBe(0);
  });

  it('shifts the due time by minutes relative to the current due time', () => {
    const base = new Date(Date.now() + 60 * 60000).toISOString();
    store.run('UPDATE card_state SET due_at=? WHERE card_id=?', [base, cardIds[0]]);

    study.cardSchedule({ cardId: cardIds[0], adjustMinutes: 15 });
    const shifted = new Date(state(cardIds[0]).due_at).getTime();
    expect(Math.round((shifted - new Date(base).getTime()) / 60000)).toBe(15);

    study.cardSchedule({ cardId: cardIds[0], adjustMinutes: -30 });
    const shiftedAgain = new Date(state(cardIds[0]).due_at).getTime();
    expect(Math.round((shiftedAgain - shifted) / 60000)).toBe(-30);
  });

  it('makes a card immediately due', () => {
    store.run('UPDATE card_state SET due_at=? WHERE card_id=?', [
      new Date(Date.now() + 10 * 86400000).toISOString(), cardIds[0],
    ]);
    expect(study.queue({ deck: deckId }).some((c) => c.id === cardIds[0])).toBe(false);

    study.cardSchedule({ cardId: cardIds[0], dueNow: true });
    expect(study.queue({ deck: deckId }).some((c) => c.id === cardIds[0])).toBe(true);
  });

  it('excludes ignored cards from the review queue and counts them in deck summaries', () => {
    study.cardSchedule({ cardId: cardIds[0], ignored: true });

    expect(state(cardIds[0]).ignored).toBe(1);
    const queued = study.queue({ deck: deckId }).map((c) => c.id);
    expect(queued).not.toContain(cardIds[0]);
    expect(queued).toContain(cardIds[1]);

    const summary = study.deckSummaries().find((d) => d.id === deckId)!;
    expect(summary.ignored).toBe(1);
    expect(summary.total).toBe(2);
    expect(summary.due).toBe(1);
  });

  it('restores ignored cards to the review queue when un-ignored', () => {
    study.cardSchedule({ cardId: cardIds[0], ignored: true });
    study.cardSchedule({ cardId: cardIds[0], ignored: false });

    expect(state(cardIds[0]).ignored).toBe(0);
    expect(study.queue({ deck: deckId }).map((c) => c.id)).toContain(cardIds[0]);
    expect(study.deckSummaries().find((d) => d.id === deckId)!.ignored).toBe(0);
  });

  it('exposes scheduling fields through card search', () => {
    study.cardSchedule({ cardId: cardIds[0], ignored: true });
    const found = library.cardSearch({ deck: deckId }).cards.find((c) => c.id === cardIds[0])!;
    expect(found.ignored).toBe(1);
    expect(typeof found.due_at).toBe('string');
  });

  it('keeps stats due counts consistent with the queue', () => {
    const before = study.stats({ deck: deckId }).due;
    study.cardSchedule({ cardId: cardIds[0], ignored: true });
    expect(study.stats({ deck: deckId }).due).toBe(before - 1);
  });

  it('clamps the stats day window into 1..365', () => {
    expect(study.stats({ deck: deckId, days: -5 }).reviews_per_day.length).toBeLessThanOrEqual(1);
    expect(study.stats({ deck: deckId, days: 1e9 }).reviews_per_day.length).toBeLessThanOrEqual(365);
    expect(study.stats({ deck: deckId, days: 0 }).reviews_per_day.length).toBeLessThanOrEqual(30);
  });

  it('samples weakest tags from the 2000 most-lapsed cards', () => {
    store.tx(() => {
      for (let i = 0; i < 2001; i += 1) {
        const r = store.run(
          'INSERT INTO cards (deck_id, front, back, tags_json, source) VALUES (?,?,?,?,?)',
          [deckId, 'x', 'y', vault.seal('cards', 'tags_json', JSON.stringify([i === 2000 ? 'only-lowest' : 'common'])), 'user']);
        store.run('UPDATE card_state SET lapses=? WHERE card_id=?', [2001 - i, r.lastInsertRowid]);
      }
    });
    const tags = study.stats({ deck: deckId }).weakest_tags.map((t) => t.tag);
    expect(tags).toContain('common');
    expect(tags).not.toContain('only-lowest');
  });

  it('bounds the card search scan and flags truncation', () => {
    store.tx(() => {
      for (let i = 0; i < 5001; i += 1) {
        store.run(
          'INSERT INTO cards (deck_id, front, back, tags_json, source) VALUES (?,?,?,?,?)',
          [deckId,
            vault.seal('cards', 'front', i === 0 ? 'needle-front' : `front-${i}`),
            vault.seal('cards', 'back', 'back'),
            vault.seal('cards', 'tags_json', '[]'), 'user']);
      }
    });
    const found = library.cardSearch({ deck: deckId, query: 'needle-front', limit: 20, offset: 0 });
    expect(found.cards).toHaveLength(1);
    const none = library.cardSearch({ deck: deckId, query: 'no-such-text-anywhere', limit: 20, offset: 0 });
    expect(none.cards).toHaveLength(0);
    expect(none.truncated).toBe(true);
  });

  it('pages the deck list by id with a bounded page size', () => {
    library.deckCreate({ name: 'AaaFirst' });
    library.deckCreate({ name: 'BbbSecond' });
    const page1 = library.deckList({ limit: 2, offset: 0 });
    const page2 = library.deckList({ limit: 2, offset: 2 });
    expect(page1).toHaveLength(2);
    expect(page2.map((d) => d.name)).toEqual(['BbbSecond']);
    expect(page1.map((d) => d.id)).not.toContain(page2[0]!.id);
    expect(library.deckList({ limit: 10000 })).toHaveLength(3);
  });

  it('rejects empty and out-of-range overrides', () => {
    expect(() => study.cardSchedule({ cardId: cardIds[0] })).toThrow();
    expect(() => study.cardSchedule({ cardId: cardIds[0], adjustMinutes: 10001 })).toThrow();
  });
});
