#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
import fs from 'node:fs'
import { createRolePolicies } from '../role-configuration.mjs'
import { profileDeclaration } from '../workflow/profile.mjs'
const [file, out] = process.argv.slice(2)
const { directory } = createRolePolicies({ rolePolicyFile: file, projectRoot: process.cwd() })
const output = profileDeclaration(Object.keys(directory.profile()))
if (out) fs.writeFileSync(out, output)
else process.stdout.write(output)
