// Reference text a client can attach to a conversation. Everything here is also reachable through tool
// descriptions, since many clients never read resources.

export interface GuideResource {
  uri: string;
  name: string;
  title: string;
  description: string;
  mimeType: 'text/markdown';
  text: string;
}

const GUIDE = `# SmartUI MCP: how the tools fit together

## Find what to look at
1. \`smartui_list_projects\` finds the project by name.
2. \`smartui_get_build\` returns the latest build with screenshot counts per status. \`last\` lists recent builds instead.
3. \`smartui_list_screenshots\` lists screenshots with their \`screenshot_id\`, status and mismatch.

## See what changed in one screenshot
- \`smartui_get_diff_areas\`: where it changed, as rectangles.
- \`smartui_get_dom_changes\`: which page elements changed inside each area, as text only.
- \`smartui_get_change_evidence\`: the same page changes, plus image crops for areas the page changes do not explain.
- \`smartui_get_crops\`: baseline, current and diff images of any rectangle.
- \`smartui_get_dom\`: the page elements themselves, listed or searched.

## Judge a change
Each page change carries a label.

| Label | Meaning |
|---|---|
| \`bug_candidate\` | Moved or resized by more than 3 pixels with no other change to explain it |
| \`knock_on\` | Pushed by another element that was inserted, removed or resized; that element is in \`caused_by\` |
| \`dynamic_candidate\` | Same text pattern with different numbers or dates. A guess from one build: confirm it with history |
| \`minor_drift\` | Moved or resized by 3 pixels or less |
| \`needs_verdict\` | A content change only a person or the change's author can call expected or not |

\`smartui_get_screenshot_history\` shows how an element looked in earlier builds. Use it before calling anything dynamic.

## Review a whole build
\`smartui_get_review_next\` hands out one group of the same change at a time, \`smartui_submit_review_finding\` records a verdict for it, and \`smartui_finish_review\` gives pass, fail or needs a person, with the actions it proposes. Progress is saved on this machine and resumes.

## Change something
- \`smartui_set_screenshot_status\`: approve, reject, or approve and move to the baseline.
- \`smartui_propose_regions\` then \`smartui_edit_region\`: stop a change from being flagged again.
- \`smartui_run_ai_diff\` can spend AI credits; \`smartui_get_ai_diff\` reads a stored result for free. \`smartui_get_review_next\` is the one entry for reviewing or summarising a build: it uses the build's AI summary (overview, risk score, grouped changes) when one is stored, and groups the page changes itself otherwise. \`smartui_ai_summary_action\` generates a summary, approves or rejects an AI group, makes and deletes AI ignore rules, and lists them. An AI ignore rule only hides changes from later summaries: it is not an ignore region.

By default every change is confirmed by the user first. The \`SMARTUI_MCP_WRITES\` setting in the MCP client config chooses \`confirm\`, \`auto\` or \`off\`.

## How a screenshot is compared
- **Strict:** every changed pixel counts, including content that only moved.
- **Smart Ignore:** content that only shifted is not counted. Turned on with \`"smartIgnore": true\` at the top level of \`.smartui.json\`.
- **Layout:** only added, removed or unmatched elements count; text, images and colours are not compared.

A build can mix these: layout is chosen per snapshot.

## Start from nothing
\`smartui_get_setup_guide\` returns the install, config, snapshot and run steps for a test framework or a list of URLs.
`;

const DOM_FIELDS = `# Page elements and how to search them

\`smartui_get_dom\` returns the elements captured with a screenshot. Web and app-web screenshots taken through a SmartUI SDK have them; uploaded images and Figma screenshots do not. A PDF page's elements are its lines of text.

## Fields of an element
| Field | Meaning |
|---|---|
| \`element_id\` | The element's path in the page. Pass it to \`smartui_edit_region\` or \`smartui_get_screenshot_history\` |
| \`tag\` | Tag name, such as \`button\` or \`h1\`; \`text\` for a line of a PDF |
| \`id\` | The id attribute, when it has one |
| \`classes\` | Its class names |
| \`text\` | Its own text, cut at 300 characters |
| \`box\` | Position and size in screenshot pixels: \`x\`, \`y\`, \`width\`, \`height\` |

## Filters
All filters are optional and combine with "and".

| Filter | Keeps elements |
|---|---|
| \`text\` | whose text contains the value, ignoring case |
| \`tag\` | with that tag, ignoring case |
| \`id\` | with exactly that id |
| \`class_name\` | that have that class |
| \`x\`, \`y\`, \`width\`, \`height\` | whose box overlaps that rectangle; give all four |

\`side\` reads the current screenshot (default) or the baseline it was compared with. Results come in page order, \`limit\` per page.

## Examples
- Every button: \`{ "tag": "button" }\`
- The element showing a price: \`{ "text": "$870" }\`
- What sits in a changed area: the area's \`rect\` from \`smartui_get_diff_areas\` as \`x\`, \`y\`, \`width\`, \`height\`
- The same element on the baseline: the same filter with \`"side": "baseline"\`
`;

export const RESOURCES: readonly GuideResource[] = [
  { uri: 'smartui://guide', name: 'guide', title: 'SmartUI MCP guide', description: 'How the tools fit together, what the change labels mean and how screenshots are compared', mimeType: 'text/markdown', text: GUIDE },
  { uri: 'smartui://dom-fields', name: 'dom-fields', title: 'Page elements and search filters', description: 'The fields of a page element and the filters of smartui_get_dom, with examples', mimeType: 'text/markdown', text: DOM_FIELDS },
];
