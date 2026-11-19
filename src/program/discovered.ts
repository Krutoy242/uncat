/*
 * Runtime stand-in for the compile-time feature module, used by hosts that
 * resolve the virtual specifier through tsconfig paths instead of a loader
 * hook; globs the feature folder so dropping one module into it remains the
 * only step needed to extend the program family.
 */
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { globSync } from 'tinyglobby'
import { Feature } from './program.ts'

const root = join(import.meta.dirname, '..', '..')
const files = globSync('src/features/*.ts', { absolute: true, cwd: root }).toSorted()
const modules = await Promise.all(files.map((file) => import(pathToFileURL(file).href)))

const hasFeature = (mod: unknown): mod is { readonly feature: Feature } =>
  typeof mod === 'object' && mod !== null && 'feature' in mod && mod.feature instanceof Feature

export const discoveredFeatures: ReadonlyArray<Feature> = Object.freeze(modules.filter(hasFeature).map((mod) => mod.feature))