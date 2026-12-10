// Replaced at bundle time (scripts/build.mjs defines OPENPLAYER_VERSION).
declare const OPENPLAYER_VERSION: string | undefined;
export const VERSION: string = typeof OPENPLAYER_VERSION === 'string' ? OPENPLAYER_VERSION : '0.1.0-dev';
