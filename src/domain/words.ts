// Words of a text for comparing two texts. Scripts written without spaces (Chinese, Japanese, Korean) are split
// into single characters, so an edit inside a sentence still shares most of its tokens with the original.
const TOKEN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]|(?:(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])[\p{L}\p{N}$%.,])+/gu;

export function words(text: string): string[] {
  return text.toLowerCase().match(TOKEN) ?? [];
}
