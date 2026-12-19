import { describe, expect, it } from 'vitest';
import { harnessText, InvalidExplanationError, normalizeExplanation, parseExplanation } from '../functions/shared/schema';

const valid = {
  title_ja: 'AWS Quick がプラグインに対応',
  services: ['AWS Quick'],
  summary: 'AWS Quick でプラグインが使えるようになりました。',
  facts: ['エージェントやスキルを 1 つのプラグインにまとめて、1 回の操作でインストールできます。'],
  use_cases: [{ use_case: '部署単位で業務セットを配布する', who: '情シス担当者' }],
  caveats: '',
  related_updates: [],
  confidence: 'medium',
};

describe('parseExplanation', () => {
  it('JSON だけの出力を検証して返す', () => {
    expect(parseExplanation(JSON.stringify(valid))).toEqual(valid);
  });

  it('コードフェンスや前置きがあっても JSON 部分を取り出す', () => {
    const text = `解説です。\n\`\`\`json\n${JSON.stringify(valid, null, 2)}\n\`\`\`\n以上`;
    expect(parseExplanation(text).title_ja).toBe(valid.title_ja);
  });

  it('省略可能なフィールドは既定値で補う', () => {
    const { caveats: _c, related_updates: _r, ...rest } = valid;
    const parsed = parseExplanation(JSON.stringify(rest));
    expect(parsed.caveats).toBe('');
    expect(parsed.related_updates).toEqual([]);
  });

  it('JSON がない・壊れている・スキーマ不一致なら InvalidExplanation を投げる', () => {
    expect(() => parseExplanation('Could not retrieve.')).toThrow(InvalidExplanationError);
    expect(() => parseExplanation('{"title_ja": ')).toThrow(InvalidExplanationError);
    expect(() => parseExplanation(JSON.stringify({ ...valid, confidence: 'unknown' }))).toThrow(/confidence/);
    try {
      parseExplanation('{}');
    } catch (e) {
      expect((e as Error).name).toBe('InvalidExplanation');
    }
  });
});

describe('harnessText', () => {
  it('Step Functions の InvokeHarness 結果から最終メッセージのテキストを連結する', () => {
    expect(
      harnessText({ Output: { Message: { Role: 'assistant', Content: [{ Text: '{"a":' }, { Text: '1}' }] } } }),
    ).toBe('{"a":1}');
    expect(harnessText({})).toBe('');
  });
});

describe('normalizeExplanation', () => {
  it('新形式はそのまま返す', () => {
    expect(normalizeExplanation(valid as any)).toBe(valid);
  });

  it('旧形式（what_changed / 根拠つき hypotheses）を新形式にそろえる', () => {
    const legacy = {
      title_ja: 't',
      services: ['AWS Quick'],
      summary: 's',
      what_changed: '変わりました',
      hypotheses: [{ use_case: 'u', who: 'w', rationale: 'r' }],
      caveats: 'c',
      related_updates: [],
      confidence: 'low' as const,
    };
    expect(normalizeExplanation(legacy)).toEqual({
      title_ja: 't',
      services: ['AWS Quick'],
      summary: 's',
      facts: ['変わりました'],
      use_cases: [{ use_case: 'u', who: 'w' }],
      caveats: 'c',
      related_updates: [],
      confidence: 'low',
    });
  });
});
