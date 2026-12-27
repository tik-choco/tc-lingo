import { describe, expect, it, vi } from 'vitest';
import { storage } from './vault/regressions/setup';
import { loadAllReviewDays } from '../src/lib/activityLog';
import { BackupError, createBackup, isEmptyBackup, MAX_BACKUP_BYTES, parseBackup, restoreBackup } from '../src/lib/backup';
import { addCard, deleteCard, gradeCard, loadCards, updateCard } from '../src/lib/cards';
import { addConversation, loadConversations, newTurn } from '../src/lib/conversation';
import { loadLevels, recordOutputSample } from '../src/lib/level';
import { addPassage, loadPassages } from '../src/lib/reading';
import { subscribeStorageChanges } from '../src/lib/storage';
import { loadTombstones } from '../src/lib/sync/tombstones';
import { addAttempt, addTopic, loadAttempts, loadTopics } from '../src/lib/topics';

const bytes = (text: string) => new TextEncoder().encode(text);
const learning = () => ({
  cards: loadCards(), topics: loadTopics(), attempts: loadAttempts(),
  passages: loadPassages(), conversations: loadConversations(), levels: loadLevels(), reviews: loadAllReviewDays(),
});

function seed() {
  const topic = addTopic({ title: 'Dummy trip', prompt: 'Describe a trip', custom: true, language: 'English' });
  addAttempt({ topicId: topic.id, round: 1, original: 'I went by train' });
  const card = addCard({ front: 'train', meaning: '電車', language: 'English' });
  vi.advanceTimersByTime(1_000);
  addCard({ front: 'bus', meaning: 'バス', language: 'English' });
  gradeCard(card.id, 'good');
  addPassage({ language: 'English', title: 'A journey', sentences: [{ text: 'We left early.', translation: '早く出発した。', reading: '' }] });
  addConversation({ language: 'English', title: 'Station', scenario: 'Buy a ticket', turns: [newTurn({ role: 'assistant', text: 'Where to?' })] });
  recordOutputSample('English', 'I went by train', '');
  return card;
}

function code(run: () => unknown): string {
  try { run(); } catch (error) {
    if (error instanceof BackupError) return error.code;
    throw error;
  }
  return 'none';
}

describe('manual backup', () => {
  it('restores every learning store and the review history on a wiped device', () => {
    seed();
    const before = learning();
    const { json, filename, contents } = createBackup();
    expect(filename).toMatch(/^tc-lingo-backup-2026-11-1\d\.json$/);
    expect(contents).toMatchObject({ reviewDays: 1, counts: { cards: 2, topics: 1, attempts: 1, passages: 1, conversations: 1, levels: 1 } });

    storage.clear();
    expect(loadCards()).toEqual([]);
    const summary = restoreBackup(parseBackup(bytes(json)));
    expect(learning()).toEqual(before);
    expect(summary).toMatchObject({ reviews: 1, skippedDeleted: 0, stores: { cards: { added: 2, updated: 0 }, attempts: { added: 1, updated: 0 } } });
  });

  it('changes nothing when the same file is restored again', () => {
    seed();
    const { json } = createBackup();
    storage.clear();
    restoreBackup(parseBackup(bytes(json)));
    const once = learning();
    const summary = restoreBackup(parseBackup(bytes(json)));
    expect(learning()).toEqual(once);
    expect(summary.reviews).toBe(0);
    expect(summary.stores.cards).toEqual({ added: 0, updated: 0 });
  });

  it('keeps existing data, newer edits and deletions made after the backup', () => {
    const edited = addCard({ front: 'old', meaning: 'old' });
    const deleted = addCard({ front: 'deleted', meaning: 'deleted' });
    const { json } = createBackup();
    vi.advanceTimersByTime(60_000);
    updateCard(edited.id, { front: 'new' });
    deleteCard(deleted.id);
    const own = addCard({ front: 'own', meaning: 'own' });
    gradeCard(own.id, 'good');
    const before = learning();

    const summary = restoreBackup(parseBackup(bytes(json)));
    expect(learning()).toEqual(before);
    expect(summary.skippedDeleted).toBe(1);
  });

  it('merges into another deck and adds up reviews from both devices', () => {
    seed();
    const { json } = createBackup();
    storage.clear();
    const own = addCard({ front: 'own', meaning: 'own', language: 'English' });
    gradeCard(own.id, 'easy');
    const ownNow = loadCards()[0];
    expect(restoreBackup(parseBackup(bytes(json))).reviews).toBe(1);
    expect(loadCards()).toHaveLength(3);
    expect(loadCards()).toContainEqual(ownNow);
    expect(Object.values(loadAllReviewDays())).toEqual([{ English: 2 }]);
  });

  it('keeps review history that so far exists only on the local cards', () => {
    seed();
    const { json } = createBackup();
    storage.clear();
    gradeCard(addCard({ front: 'own', meaning: 'own', language: 'English' }).id, 'good');
    storage.removeItem('tc-lingo:review-activity-v1');
    restoreBackup(parseBackup(bytes(json)));
    expect(Object.values(loadAllReviewDays())).toEqual([{ English: 2 }]);
  });

  it('never exports deletions, and ignores them in a file', () => {
    const card = addCard({ front: 'kept', meaning: 'kept' });
    const file = JSON.parse(createBackup().json);
    expect(file.data.tombstones).toEqual([]);
    file.data.cards = [];
    file.data.tombstones = [{ store: 'cards', id: card.id, deletedAt: '2026-11-15T00:00:00.000Z' }];
    restoreBackup(parseBackup(bytes(JSON.stringify(file))));
    expect(loadCards()).toMatchObject([{ id: card.id }]);
    expect(loadTombstones()).toEqual([]);
  });

  it('leaves out settings, secrets and unknown card fields', () => {
    const card = seed();
    storage.setItem('tc-lingo:cards-v1', JSON.stringify(loadCards().map((c) => c.id === card.id ? { ...c, extra: 'DUMMY-SECRET' } : c)));
    for (const key of ['tc-shared-llm-config-v1', 'tc-lingo:settings-v1', 'tc-lingo:assistant-chat-v1', 'mistvault:dummy', 'did:dummy']) {
      storage.setItem(key, JSON.stringify({ apiKey: 'DUMMY-SECRET' }));
    }
    const { json } = createBackup();
    expect(json).not.toContain('DUMMY-SECRET');
    expect(Object.keys(JSON.parse(json).data).sort()).toEqual(
      ['app', 'attempts', 'cards', 'conversations', 'levels', 'passages', 'reviewActivity', 'tombstones', 'topics', 'v']);
  });

  it('rejects damaged, foreign, newer and oversized files without writing', () => {
    seed();
    const { json } = createBackup();
    const change = (edit: (file: any) => void) => { const file = JSON.parse(json); edit(file); return bytes(JSON.stringify(file)); };
    const badByte = bytes(json);
    badByte[json.indexOf('train')] = 0xff;
    const before = [...storage.values];

    expect(code(() => parseBackup(bytes('')))).toBe('invalid');
    expect(code(() => parseBackup(bytes('null')))).toBe('invalid');
    expect(code(() => parseBackup(bytes(json.slice(0, -20))))).toBe('invalid');
    expect(code(() => parseBackup(badByte))).toBe('invalid');
    expect(code(() => parseBackup(change((f) => { f.format = 'tc-books-backup'; })))).toBe('invalid');
    expect(code(() => parseBackup(change((f) => { delete f.data.cards; })))).toBe('invalid');
    expect(code(() => parseBackup(change((f) => { f.data.cards[0].dueAt = 'soon'; })))).toBe('invalid');
    expect(code(() => parseBackup(change((f) => { f.data.cards.push(f.data.cards[0]); })))).toBe('invalid');
    expect(code(() => parseBackup(change((f) => { f.version = 2; })))).toBe('version');
    expect(code(() => parseBackup(new Uint8Array(MAX_BACKUP_BYTES + 1)))).toBe('too-large');
    expect([...storage.values]).toEqual(before);
  });

  it('keeps existing data when storage fills up during a restore', () => {
    seed();
    const { json } = createBackup();
    storage.clear();
    addCard({ front: 'own', meaning: 'own' });
    const before = learning();
    const setItem = storage.setItem.bind(storage);
    vi.spyOn(storage, 'setItem').mockImplementation((key, value) => {
      if (key === 'tc-lingo:conversations-v1') throw new DOMException('full', 'QuotaExceededError');
      setItem(key, value);
    });
    expect(code(() => restoreBackup(parseBackup(bytes(json))))).toBe('save');
    expect(learning()).toEqual(before);
  });

  it('announces a restore as a local change so an enabled vault saves it', () => {
    seed();
    const { json } = createBackup();
    storage.clear();
    const sources: string[] = [];
    const stop = subscribeStorageChanges((change) => sources.push(change.source));
    restoreBackup(parseBackup(bytes(json)));
    stop();
    expect(sources.at(-1)).toBe('local');
  });

  it('recognizes a device with nothing to save', () => {
    expect(isEmptyBackup(createBackup().contents)).toBe(true);
  });
});
