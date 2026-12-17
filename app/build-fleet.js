#!/usr/bin/env node
/**
 * Bundles only the fleet view (app/src/fleet-main.ts) into app/dist/fleet.js.
 * Uses esbuild alone: no Vite, no Next.js, so it builds in about a second.
 */
'use strict'

const esbuild = require('esbuild')
const path = require('path')

esbuild.buildSync({
  entryPoints: [path.join(__dirname, 'src', 'fleet-main.ts')],
  bundle: true,
  platform: 'node',
  target: 'node18',
  outfile: path.join(__dirname, 'dist', 'fleet.js'),
  sourcemap: false,
  logLevel: 'warning',
})
console.log('Built app/dist/fleet.js')
