export type Language = 'ko' | 'en';
export type LanguageSetting = 'auto' | Language;

// An object so tests can pin the locale: the PC they run on may be a Korean one.
export const system = { locale: (): string => Intl.DateTimeFormat().resolvedOptions().locale };

export function readLanguageSetting(value: unknown): LanguageSetting {
  return value === 'ko' || value === 'en' ? value : 'auto';
}

export function hubLanguage(setting: LanguageSetting): Language {
  if (setting !== 'auto') return setting;
  const locale = system.locale();
  return locale === 'ko' || locale.startsWith('ko-') ? 'ko' : 'en';
}
