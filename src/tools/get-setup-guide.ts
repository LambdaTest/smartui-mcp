import { z } from 'zod/v4';
import { ENV_VAR } from '../constants/index.js';
import { defineTool, READ_ONLY } from '../mcp/tool.js';

const CLI = '@lambdatest/smartui-cli';
const CONFIG_FILE = '.smartui.json';

interface Framework {
  label: string;
  // The SDK package that adds the snapshot call; none for a list of URLs, which the CLI opens itself.
  driver: string | null;
  snapshot: string;
  run: string;
  // Something about this framework the steps do not work without.
  note?: string;
}

// Package names and call signatures as published; each call takes an optional options object last.
const FRAMEWORKS = {
  playwright: {
    label: 'Playwright',
    driver: '@lambdatest/playwright-driver',
    snapshot: "const { smartuiSnapshot } = require('@lambdatest/playwright-driver');\n\nawait page.goto('https://example.com/pricing');\nawait smartuiSnapshot(page, 'Pricing');",
    run: 'npx playwright test',
  },
  selenium: {
    label: 'Selenium (JavaScript)',
    driver: '@lambdatest/selenium-driver',
    snapshot: "const { smartuiSnapshot } = require('@lambdatest/selenium-driver');\n\nawait driver.get('https://example.com/pricing');\nawait smartuiSnapshot(driver, 'Pricing');",
    run: 'node test.js',
  },
  cypress: {
    label: 'Cypress',
    driver: '@lambdatest/cypress-driver',
    snapshot: "// cypress/support/e2e.js\nimport '@lambdatest/cypress-driver';\n\n// in a test\ncy.visit('https://example.com/pricing');\ncy.smartuiSnapshot('Pricing');",
    run: 'npx cypress run',
    // Cypress 16 removed Cypress.env(), which the driver reads; its snapshot call throws there.
    note: 'Use Cypress 10 to 15. With Cypress 16 the driver (1.0.9-beta.4) fails on the snapshot call with "Cypress.env() was removed"; pin cypress@15 until a newer driver is published.',
  },
  puppeteer: {
    label: 'Puppeteer',
    driver: '@lambdatest/puppeteer-driver',
    snapshot: "const { smartuiSnapshot } = require('@lambdatest/puppeteer-driver');\n\nawait page.goto('https://example.com/pricing');\nawait smartuiSnapshot(page, 'Pricing');",
    run: 'node test.js',
  },
  webdriverio: {
    label: 'WebdriverIO',
    driver: '@lambdatest/wdio-driver',
    snapshot: "const { smartuiSnapshot } = require('@lambdatest/wdio-driver');\n\nawait browser.url('https://example.com/pricing');\nawait smartuiSnapshot(browser, 'Pricing');",
    run: 'npx wdio run wdio.conf.js',
  },
  static_urls: {
    label: 'A list of URLs, no test code',
    driver: null,
    snapshot: '[\n  { "name": "Pricing", "url": "https://example.com/pricing" },\n  { "name": "Login", "url": "https://example.com/login", "waitForTimeout": 1000 }\n]',
    run: '',
  },
} as const satisfies Record<string, Framework>;

type FrameworkName = keyof typeof FRAMEWORKS;

interface Step {
  step: number;
  title: string;
  detail: string;
  command?: string;
  file?: string;
  content?: string;
}

function steps(name: FrameworkName, projectName: string): Step[] {
  const framework: Framework = FRAMEWORKS[name];
  const credentials = `PROJECT_NAME='${projectName}' ${ENV_VAR.USERNAME}=<username> ${ENV_VAR.ACCESS_KEY}=<access key>`;
  const list: Omit<Step, 'step'>[] = [
    {
      title: 'Install',
      detail: framework.driver ? `The SmartUI CLI runs the tests and uploads the snapshots; the driver adds the snapshot call to ${framework.label}.` : 'The SmartUI CLI opens each URL itself and uploads the screenshots.',
      command: `npm install --save-dev ${CLI}${framework.driver ? ` ${framework.driver}` : ''}`,
    },
    {
      title: 'Choose browsers and viewports',
      detail: `Creates ${CONFIG_FILE}. Under "web", browsers can be chrome, firefox, safari and edge, and viewports is a list of up to 5 widths, each as [width] or [width, height].`,
      command: `npx smartui config:create ${CONFIG_FILE}`,
      file: CONFIG_FILE,
      content: '{\n  "web": {\n    "browsers": ["chrome", "firefox"],\n    "viewports": [[1920], [1366], [375]]\n  }\n}',
    },
  ];
  if (framework.driver) {
    list.push(
      { title: 'Add a snapshot where the page is ready', detail: 'One call per page state to compare. The name identifies the screenshot across builds, so keep it stable.', content: framework.snapshot },
      {
        title: 'Run the tests through SmartUI',
        detail: `PROJECT_NAME names the project; a new name creates it, and no project token is needed. The user sets the credentials in their own shell or CI secrets: never ask for them in chat or write them into a file.`,
        command: `${credentials} npx smartui --config ${CONFIG_FILE} exec -- ${framework.run}`,
      },
    );
  } else {
    list.push(
      { title: 'List the URLs', detail: 'Creates urls.json with examples; replace them with the pages to capture. waitForTimeout is optional, in milliseconds.', command: 'npx smartui config:create-web-static urls.json', file: 'urls.json', content: framework.snapshot },
      {
        title: 'Capture them',
        detail: `PROJECT_NAME names the project; a new name creates it, and no project token is needed. The user sets the credentials in their own shell or CI secrets: never ask for them in chat or write them into a file.`,
        command: `${credentials} npx smartui --config ${CONFIG_FILE} capture urls.json`,
      },
    );
  }
  list.push({
    title: 'Read the result',
    detail:
      'The first build of a project becomes its baseline, so it shows no changes. Run again after a change, then call smartui_list_projects to find the project and smartui_get_build for its latest build.',
  });
  return list.map((entry, index) => ({ step: index + 1, ...entry }));
}

// Here as well as in the server instructions: an agent reads a tool result more reliably than the instructions (a fresh
// Haiku session that called this tool named the skill but gave the user no way to get it).
const MIGRATION_SKILLS = {
  when: 'The project uses Percy or Applitools today (a @percy/* or @applitools/* package, .percy.yml, applitools.config.js, percySnapshot or eyes.check calls).',
  use: 'The TestMu AI migration skills percy-migration-skill and applitools-migration-skill (LambdaTest/agent-skills) convert the calls, config and CI. Use them if they are available.',
  if_not_available:
    'Before converting by hand, tell the user the skills exist and how to add them, and ask whether to continue without them. ' +
    'Do not install them yourself.',
  install_claude_code: ['/plugin marketplace add LambdaTest/agent-skills', '/plugin install testmu-migrations@testmu-agent-skills'],
  install_other_agents: 'npx agentskillsforall add https://github.com/LambdaTest/agent-skills.git --skill percy-migration-skill (or applitools-migration-skill)',
};

export const getSetupGuide = defineTool({
  name: 'smartui_get_setup_guide',
  title: 'Get the steps to add SmartUI to a project',
  description:
    'Step-by-step setup for taking SmartUI screenshots from a test framework, or from a plain list of URLs with no ' +
    'test code: what to install, the browser and viewport config, where the snapshot call goes, and the command that ' +
    'runs it. Returns instructions only; it changes nothing and calls no service. Follow the steps in the user\'s ' +
    'project. For a suite that uses Percy or Applitools today, the TestMu AI migration skills (percy-migration-skill, ' +
    'applitools-migration-skill) convert its calls, config and CI, and use this guide for the install and run steps. Read-only.',
  input: z
    .object({
      framework: z.enum(Object.keys(FRAMEWORKS) as [FrameworkName, ...FrameworkName[]]).describe('The test framework in use, or static_urls for a list of URLs with no test code'),
      // The name is written into a shell command the agent may run, so it cannot hold anything a shell would act on.
      project_name: z
        .string()
        .trim()
        .regex(/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,99}$/, 'project_name can use letters, digits, spaces, dots, dashes and underscores; leave it out to get a placeholder')
        .optional()
        .describe('SmartUI project name to put in the commands: letters, digits, spaces, dots, dashes and underscores. A placeholder when left out'),
    })
    .strict(),
  hints: READ_ONLY,
  ownText: true,
  async run(input) {
    const guide = steps(input.framework, input.project_name ?? '<project name>');
    const note = (FRAMEWORKS[input.framework] as Framework).note;
    return {
      summary: `${FRAMEWORKS[input.framework].label}: ${guide.length} steps to the first SmartUI build.${note ? ` ${note}` : ''}`,
      data: {
        framework: input.framework,
        ...(note ? { note } : {}),
        steps: guide,
        other_frameworks: Object.keys(FRAMEWORKS).filter((name) => name !== input.framework),
        migrating_from_percy_or_applitools: MIGRATION_SKILLS,
      },
    };
  },
});
