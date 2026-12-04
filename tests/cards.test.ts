import { expect, it, vi } from 'vitest';
import { storage } from './vault/regressions/setup';
import { addCard, loadCards, updateCard } from '../src/lib/cards';

// Fails card writes while `state.failing` is true, then lets them through.
function failCardWrites() {
  const setItem = storage.setItem.bind(storage);
  const state = { failing: true };
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(storage, 'setItem').mockImplementation((key, value) => {
    if (state.failing && key === 'tc-lingo:cards-v1') throw new DOMException('Storage quota exceeded', 'QuotaExceededError');
    setItem(key, value);
  });
  return state;
}

it('a failed card write returns null and leaves the stored card unchanged', () => {
  const card = addCard({ front: '猫', meaning: 'cat' });
  failCardWrites();
  expect(updateCard(card.id, { front: '犬', meaning: 'dog' })).toBeNull();
  expect(loadCards()).toMatchObject([{ id: card.id, front: '猫', meaning: 'cat' }]);
});

it('retrying the same edit once writes recover persists every field', () => {
  const card = addCard({ front: '猫', meaning: 'cat' });
  const writes = failCardWrites();
  const edit = {
    front: '犬',
    reading: 'いぬ',
    meaning: 'dog',
    exampleSentence: '犬が好きです。',
    context: 'pets',
    cloze: '___が好きです。',
  };
  expect(updateCard(card.id, edit)).toBeNull();
  writes.failing = false;
  expect(updateCard(card.id, edit)).toMatchObject(edit);
  expect(loadCards()).toMatchObject([{ id: card.id, ...edit }]);
});

it('changing the example sentence clears the translation of the old sentence', () => {
  const card = addCard({ front: '猫', meaning: 'cat', exampleSentence: '猫が好きです。', exampleSentenceTranslation: 'I like cats.' });
  expect(updateCard(card.id, { exampleSentence: '猫が寝ています。' })).toMatchObject({
    exampleSentence: '猫が寝ています。',
    exampleSentenceTranslation: '',
  });
  expect(loadCards()).toMatchObject([{ id: card.id, exampleSentence: '猫が寝ています。', exampleSentenceTranslation: '' }]);
});

it('edits that keep the example sentence keep its translation', () => {
  const card = addCard({ front: '猫', meaning: 'cat', exampleSentence: '猫が好きです。', exampleSentenceTranslation: 'I like cats.' });
  expect(updateCard(card.id, { meaning: 'feline', exampleSentence: ' 猫が好きです。 ' })).toMatchObject({
    meaning: 'feline',
    exampleSentence: '猫が好きです。',
    exampleSentenceTranslation: 'I like cats.',
  });
});

it('a changed example sentence keeps a replacement translation given in the same edit', () => {
  const card = addCard({ front: '猫', meaning: 'cat', exampleSentence: '猫が好きです。', exampleSentenceTranslation: 'I like cats.' });
  expect(updateCard(card.id, { exampleSentence: '犬が好きです。', exampleSentenceTranslation: 'I like dogs.' })).toMatchObject({
    exampleSentence: '犬が好きです。',
    exampleSentenceTranslation: 'I like dogs.',
  });
});
