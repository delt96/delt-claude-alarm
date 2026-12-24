// Shared by test/dashboard-flow-markdown.test.ts (flow.html) and test/dashboard-markdown.test.ts (js/markdown.js): both run these inputs.
import assert from 'node:assert/strict';

export const BLOCK_INPUTS: string[] = [
  "# a\n## b\n### c\n#### d\n##### e\n###### `f`",
  "#a",
  "####### x",
  "## 제목 ##",
  "# <script>alert(1)</script>",
  "- a\n  - b\n    - c\n- d",
  "1. a\n2. b\n3) c",
  "3. a\n4. b",
  "1234567890. 항목",
  "- a\n1. b\n2. c\n- d",
  "1. a\n   - b\n   - c\n2. d",
  "- a\n - b\n  - c",
  "- a\n - b\n   - c",
  "- a\n  - b\n   - c\n  - d",
  "- a\n    - b\n  - c\n- d",
  "- a\n  more\n- b",
  "- a\n\n- b",
  "- a\n\ntext",
  "- <script>x</script>",
  "본문\n3) 첫 항목\n4) 둘째 항목",
  "본문\n-",
  "목록\n- a",
  "목록\n1. a",
  "| a | b |\n|---|:-:|\n| 1 |  |\n|  | x \\| y |\n뒤 문단",
  "a | b\n--- | ---\n| 1 | 2 | 3 |",
  "제목\n|---|\n| 값 |",
  "| a |\n|---|\n| 1 ||",
  "| 제목 |\n:---:\n| 값 |",
  "| a |\n|---|\n| 1 |\n\n| 2 |",
  "| <script>x</script> |\n|---|\n| [l](https://h/) |",
  "a\n---",
  "a\n\n---\n\n***",
  "a\nb **c**\n\nd",
  "a\r\nb",
  "~~~\r\na\rb\r\n~~~",
  "---\ntitle: <b>x</b>\nstatus: **y**\n---\n# T",
  "---\nno end",
  "---\n# 제목\n본문\n---\n뒤",
  "1. 가\n\n   설명\n\n2. 나",
  "~~~\n<b>x</b> **y** `z`\n~~~",
  "````md\n```js\nx\n```\n````\nafter",
  "```\na\n~~~\n```",
  "```\na\n``` js\n```",
  "``` a`b\n# h",
  "- item\n  ```\n  # not heading\n    deeper\n  ```\n- next",
  "본문\n  ```\n  # x\n  ```",
  "1. 설정\n   ```bash\n   npm i <b>\n   ```\n2. 검증",
  "1. 설정\n\n   ```\n   x\n     y\n   ```\n\n2. 검증",
  "- a\n  - b\n    ~~~\n    c\n    ~~~\n  - d",
  "1. a\n```\nx\n```\n2. b",
  "1. a\n   ```\n   <script>x</script>",
  "1. ```sh\n   npm i <b>\n   ```\n2. 확인\n\n## 다음",
  "- ~~~\n  a\n    b\n  ~~~\n- c",
  "-\t```\n\tx\n\t```",
  "1. ```\n   <script>x</script>",
  "### T1: 첫 작업\n본문\n```\ncode\n```\u200B\n완료 조건: 하나\n\n### T2: 둘째 작업\n완료 조건: 둘",
  "### T1: 첫 작업\n본문\n```\ncode\n```\u2060\n완료 조건: 하나\n\n### T2: 둘째 작업\n완료 조건: 둘",
  "### T1: 첫 작업\n본문\n```\ncode\n``` \u200B \n완료 조건: 하나\n\n### T2: 둘째 작업\n완료 조건: 둘",
  "```\na\n``` x\u200B\n```",
  "| A | B |\n|---|---|\n| 1 | 2 |\n- 선택지 A | B\n- 둘째",
  "A | B\n---|---\n1. a | b",
  "A | B\n--- | ---\nfoo | bar\nbaz | <b>q</b>\n\n뒤",
  "A | B\n---|---\nfoo | bar\n문단",
  "| A |\n|---|\n| 1 |\n## 제목 | x",
  "| A |\n|---|\n```\n| 1 |\n```",
  "text\n```\n<script>alert(1)</script>\n# x",
  "### T1: 보이는 작업\n본문\n~~~\n### T9: hidden\n~~~\n완료 조건: 끝",
  "### T1: 보이는 작업\n본문\n````\n```\n### T9: hidden\n```\n````\n완료 조건: 끝",
  "### T1: 보이는 작업\n본문\n   ```\n### T9: hidden\n   ```\n완료 조건: 끝",
  "### T1: 보이는 작업\n본문\n```\n### T9: hidden\n``` x\n```\n완료 조건: 끝",
  "<script>alert(1)</script>\n# <img src=x onerror=alert(1)>\n- <a href=\"javascript:alert(1)\">x</a>\n  1. [x](javascript:alert(1)) [y](data:text/html,1)\n\n| <b>h</b> | [a](http://h/\"onmouseover=x) |\n|---|---|\n| `<b>x</b>` | <iframe> |\n\n\uE0000\uE001 `c`",
];

export const INLINE_INPUTS: string[] = [
  "<script>alert(1)</script>",
  "<img src=x onerror=alert(1)>",
  "a <b>bold</b> c",
  "x `<b>x</b>` y",
  "`a**b**c`",
  "**`a**b`**",
  "``a`b``",
  "`` `<b>` ``",
  "`a`` b`",
  "``a` b",
  "`  `",
  "x ``**y**`` `z`",
  "[x](javascript:alert(1))",
  "[x](data:text/html,<script>alert(1)</script>)",
  "[a](http://h/\"onmouseover=x)",
  "[<b>](http://h/)",
  "[`#1`](https://g/1)",
  "\uE0000\uE001 `c`",
  "[x](https://h/\uE0000\uE001) `<b>`",
  "`<b>` https://h/%EE%80%800%EE%80%81",
  "[a](http://x/) https://h/%EE%80%800%EE%80%81",
  "`x` [https://h/%EE%80%800%EE%80%81](https://h/%EE%80%800%EE%80%81)",
  "[https://h/`x`](https://h/%EE%80%800%EE%80%81)",
  "**http://h/x**",
  "a * b * c",
  "*x*",
  "**https://example.com/a**뒤",
  "**https://example.com/a.**에서",
];

export const INLINE_EXTRA: string[] = [
  "<a href=\"javascript:alert(1)\">x</a>",
  "[<img src=x onerror=1>](http://h/)",
  "`</code><script>x</script>`",
  "https://h/<script>",
  "**<script>**",
];

const ALLOWED_TAGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'br', 'ul', 'ol', 'li', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'pre', 'code', 'a', 'strong', 'hr']);

// fileRefs: the session page also turns file:// links into a span; the Flow page does not.
export function assertOnlyAllowedMarkup(html: string, input: string, { fileRefs = false } = {}) {
  const tags = [...html.matchAll(/<(\/?)([a-zA-Z][a-zA-Z0-9]*)([^>]*)>/g)];
  assert.equal(tags.length, (html.match(/</g) || []).length, `stray "<" for ${JSON.stringify(input)}: ${html}`);
  for (const [whole, closing, name, attrs] of tags) {
    if (fileRefs && name === 'span') {
      if (closing) assert.equal(attrs, '', whole);
      else assert.match(attrs, /^ class="fref" title="[^"<]*"$/, `attributes on ${whole} for ${JSON.stringify(input)}`);
      continue;
    }
    assert.ok(ALLOWED_TAGS.has(name), `tag ${whole} for ${JSON.stringify(input)}`);
    if (closing || name !== 'a') {
      assert.equal(attrs, '', `attributes on ${whole} for ${JSON.stringify(input)}`);
      continue;
    }
    const pairs = [...attrs.matchAll(/ ([a-z]+)="([^"]*)"/g)];
    assert.equal(pairs.map((p) => p[0]).join(''), attrs, `unparsed attributes in ${whole}`);
    assert.deepEqual(pairs.map((p) => p[1]), ['href', 'target', 'rel'], whole);
    assert.match(pairs[0][2], /^https?:\/\//i, whole);
  }
}
