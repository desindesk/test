/**
 * Capacitor Installed Mobile App Configuration (MOBILE-01, Tech §§2, 14, 32).
 * Uses shared React UI bundle (`apps/web/dist`) + native SQLite persistence plugin
 * (native SQLite plugin binding & iOS/Android OS suspend acceptance tests remain open under MOBILE-01).
 */
export interface CapacitorMobileConfig {
  readonly appId: string;
  readonly appName: string;
  readonly webDir: string;
  readonly server: {
    readonly androidScheme: 'https';
    readonly iosScheme: 'https';
  };
}

const config: CapacitorMobileConfig = {
  appId: 'com.creativeworkos.studio',
  appName: 'Creative Work OS',
  webDir: '../web/dist',
  server: {
    androidScheme: 'https',
    iosScheme: 'https',
  },
};

export default config;
