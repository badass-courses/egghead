import type { CourseBuilderAuthConfig } from '@coursebuilder/core/auth'

/** The installed SDK and middleware consumers need only Auth.js's selected
 * secret. Preserve its value, including rotation arrays, without the config. */
export function sdkAuthConfigFromSecret(secret: CourseBuilderAuthConfig['secret']): CourseBuilderAuthConfig {
  return secret ? { secret } : {}
}
