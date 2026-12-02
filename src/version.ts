declare const __PACKAGE_VERSION__: string | undefined;

// Set by the build from package.json; source runs (tests, tsx) have no build step.
export const VERSION = typeof __PACKAGE_VERSION__ === 'string' ? __PACKAGE_VERSION__ : '0.0.0-dev';
