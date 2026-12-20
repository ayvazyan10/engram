import { expect, it } from 'vitest';
import { ContradictionDetector } from './ContradictionDetector.ts';

it('reports bare numeric value changes as contradiction signals', () => {
  const detector = new ContradictionDetector();
  expect(detector.analyzeContradiction('The service uses port 4902.', 'The service uses port 4901'))
    .toContainEqual(expect.objectContaining({ type: 'value_change' }));
});

it('does not flag matching numeric values or different statements', () => {
  const detector = new ContradictionDetector();
  expect(detector.analyzeContradiction('The service uses port 4901.', 'The service uses port 4901')).toEqual([]);
  expect(detector.analyzeContradiction('The service uses port 4901', 'The client retries 3 times')).toEqual([]);
});

it.each([
  ['Тестовый сервер не использует порт 8080 для прокси', 'Тестовый сервер использует порт 8080 для прокси', 'negation'],
  ['Релизы выходят по понедельникам, по пятницам больше не выпускаем', 'Релизы выходят по пятницам', 'value_change'],
  ['Сервис теперь слушает другой порт', 'Раньше сервис слушал другие порты', 'temporal_override'],
  ['Оператор запретил бенчмарки во время работы', 'Оператор разрешил бенчмарки во время работы', 'opposite_sentiment'],
])('finds Russian signals: %s', (newer, older, type) => {
  expect(new ContradictionDetector().analyzeContradiction(newer, older)).toContainEqual(expect.objectContaining({ type }));
});

it('does not take different statements in another alphabet for a changed number', () => {
  const detector = new ContradictionDetector();
  expect(detector.analyzeContradiction('Оператор купил 5 ламп для кухни', 'Статья набрала 120 просмотров за неделю')).toEqual([]);
  expect(detector.analyzeContradiction('東京有 3 個辦公室', '北京的天氣是 20 度')).toEqual([]);
  expect(detector.analyzeContradiction('Сервис слушает порт 4902', 'Сервис слушает порт 4901'))
    .toContainEqual(expect.objectContaining({ type: 'value_change' }));
});
