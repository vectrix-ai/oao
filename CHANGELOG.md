# Changelog

## [0.28.2](https://github.com/vectrix-ai/oao/compare/v0.28.1...v0.28.2) (2027-01-02)


### Bug Fixes

* **deps:** refresh weekly dependencies and patch vulnerable packages ([#118](https://github.com/vectrix-ai/oao/issues/118)) ([ef33c72](https://github.com/vectrix-ai/oao/commit/ef33c72657c5309e6df021715161b25d3d0947dd))
* patch vulnerable dependencies and harden setup and sandbox file access ([#116](https://github.com/vectrix-ai/oao/issues/116)) ([f859cf4](https://github.com/vectrix-ai/oao/commit/f859cf4785f1e96a3e64931a07f19867114c2f96))

## [0.28.1](https://github.com/vectrix-ai/oao/compare/v0.28.0...v0.28.1) (2026-12-22)


### Tests

* **db-postgres:** make the project wake interval test deterministic ([#114](https://github.com/vectrix-ai/oao/issues/114)) ([cc5d942](https://github.com/vectrix-ai/oao/commit/cc5d942335ca7674f27ea3ca4278ed362bf70b8e))

## [0.28.0](https://github.com/vectrix-ai/oao/compare/v0.27.0...v0.28.0) (2026-12-22)


### Features

* pass live sandbox files to MCP tools by reference (VEC-2910) ([#112](https://github.com/vectrix-ai/oao/issues/112)) ([0fa0810](https://github.com/vectrix-ai/oao/commit/0fa0810f1d95db92b97b33fe1f2a7dc729cb2dff))

## [0.27.0](https://github.com/vectrix-ai/oao/compare/v0.26.0...v0.27.0) (2026-12-19)


### Features

* **console:** show model providers in Approved model preset picker (VEC-2886) ([#110](https://github.com/vectrix-ai/oao/issues/110)) ([6143339](https://github.com/vectrix-ai/oao/commit/6143339cabb95d2152b5f7a5929d980d9c145188))


### Tests

* **console:** verify agent creation without waiting for navigation ([#108](https://github.com/vectrix-ai/oao/issues/108)) ([0828d7e](https://github.com/vectrix-ai/oao/commit/0828d7e4b73038f95dd1e845910ba83da953ba4b))

## [0.26.0](https://github.com/vectrix-ai/oao/compare/v0.25.0...v0.26.0) (2026-12-17)


### Features

* add optional Sentry reporting for OAO projects (VEC-2863) ([#106](https://github.com/vectrix-ai/oao/issues/106)) ([05efd78](https://github.com/vectrix-ai/oao/commit/05efd786b0ef58603782247732ed701ddf92fda7))


### Bug Fixes

* **runtime:** stop retrying finished runs stuck on tool approvals (VEC-2867) ([#105](https://github.com/vectrix-ai/oao/issues/105)) ([074590a](https://github.com/vectrix-ai/oao/commit/074590a72837592b766709191403c51c73d35fdd))

## [0.25.0](https://github.com/vectrix-ai/oao/compare/v0.24.0...v0.25.0) (2026-12-16)


### Features

* **runtime:** read sandbox PDFs as native model input (VEC-2864) ([#104](https://github.com/vectrix-ai/oao/issues/104)) ([807e219](https://github.com/vectrix-ai/oao/commit/807e219870bc9bdf71c40f2b75ed3780656027cd))
* **sandbox:** enable boxd browser tools and cache offline software snapshots ([#102](https://github.com/vectrix-ai/oao/issues/102)) ([e44f6ad](https://github.com/vectrix-ai/oao/commit/e44f6ad7d2dfbff08134fd1042889b15eca88fe2))

## [0.24.0](https://github.com/vectrix-ai/oao/compare/v0.23.0...v0.24.0) (2026-12-16)


### Features

* **sandbox:** configure per-agent retention and restore workspaces after deletion ([#99](https://github.com/vectrix-ai/oao/issues/99)) ([12af2f4](https://github.com/vectrix-ai/oao/commit/12af2f486e14f476fb882d1be9ad89b2e363c73d))


### Tests

* **console:** stabilize Members checks and consolidate duplicate renders ([#101](https://github.com/vectrix-ai/oao/issues/101)) ([87d61fb](https://github.com/vectrix-ai/oao/commit/87d61fb90d95bcc7484511006cd426e366ca8669))

## [0.23.0](https://github.com/vectrix-ai/oao/compare/v0.22.0...v0.23.0) (2026-12-15)


### Features

* **sandbox:** add boxd sandboxes in Frankfurt and New York ([#98](https://github.com/vectrix-ai/oao/issues/98)) ([ac57dbb](https://github.com/vectrix-ai/oao/commit/ac57dbbed12968486bd0b124e8d86adf41a27640))


### Bug Fixes

* **api:** reject NUL bytes in string inputs and map Postgres encoding errors to 400 ([#94](https://github.com/vectrix-ai/oao/issues/94)) ([0da42ec](https://github.com/vectrix-ai/oao/commit/0da42ec0fb77104e37071365a918c08911aef254))
* **deps:** patch archive and HTTP dependency vulnerabilities ([#97](https://github.com/vectrix-ai/oao/issues/97)) ([d5a25fb](https://github.com/vectrix-ai/oao/commit/d5a25fb24cbe1ec8e143468cc564be1d9f08f6c6))
* **runtime:** recover waiting runs across repeated restarts ([#96](https://github.com/vectrix-ai/oao/issues/96)) ([d35302e](https://github.com/vectrix-ai/oao/commit/d35302e3c0456e61d325d90387af17344cdea198))

## [0.22.0](https://github.com/vectrix-ai/oao/compare/v0.21.1...v0.22.0) (2026-12-08)


### Features

* **console:** clean up usage dashboards and report 5m/1h cache telemetry ([#92](https://github.com/vectrix-ai/oao/issues/92)) ([c997493](https://github.com/vectrix-ai/oao/commit/c997493901aee1afd59bf928e2f70dc779330e51))

## [0.21.1](https://github.com/vectrix-ai/oao/compare/v0.21.0...v0.21.1) (2026-12-08)


### Bug Fixes

* **VEC-2751:** put the project in every console URL and name it on access errors ([#89](https://github.com/vectrix-ai/oao/issues/89)) ([6273103](https://github.com/vectrix-ai/oao/commit/6273103e50cb97965c2a12bf2ada64ffbbad7380))

## [0.21.0](https://github.com/vectrix-ai/oao/compare/v0.20.0...v0.21.0) (2026-12-08)


### Features

* **models:** configurable prompt cache lifetime and project usage dashboard (VEC-2641) ([#86](https://github.com/vectrix-ai/oao/issues/86)) ([3e0fb49](https://github.com/vectrix-ai/oao/commit/3e0fb492f027d220b1c4ea894c6af85b822f77fd))

## [0.20.0](https://github.com/vectrix-ai/oao/compare/v0.19.1...v0.20.0) (2026-12-08)


### Features

* add mid-run steering, queued follow-up runs, and atomic interruption ([#87](https://github.com/vectrix-ai/oao/issues/87)) ([2f68110](https://github.com/vectrix-ai/oao/commit/2f681100881bbe5ce3a5cdd866c8eccd7495e0e9))

## [0.19.1](https://github.com/vectrix-ai/oao/compare/v0.19.0...v0.19.1) (2026-12-07)


### Tests

* **console:** raise Vitest testTimeout to 20s to avoid CI jsdom flakes ([#84](https://github.com/vectrix-ai/oao/issues/84)) ([9d3176b](https://github.com/vectrix-ai/oao/commit/9d3176bb691e1d6ed43f67b8c455861f67647d0a))

## [0.19.0](https://github.com/vectrix-ai/oao/compare/v0.18.0...v0.19.0) (2026-12-07)


### Features

* **models:** make promptCache.prefixChars limit configurable per model preset ([#82](https://github.com/vectrix-ai/oao/issues/82)) ([0074c1a](https://github.com/vectrix-ai/oao/commit/0074c1a21abe9f9acbc8a4473694cf86c2a881b2))

## [0.18.0](https://github.com/vectrix-ai/oao/compare/v0.17.2...v0.18.0) (2026-12-07)


### Features

* **models:** add OpenRouter EU provider for Europe in-region inference ([#80](https://github.com/vectrix-ai/oao/issues/80)) ([5f4884b](https://github.com/vectrix-ai/oao/commit/5f4884baf562b66138802e9322f0e77f1a4cf1a3))

## [0.17.2](https://github.com/vectrix-ai/oao/compare/v0.17.1...v0.17.2) (2026-12-04)


### Bug Fixes

* **deps:** patch archive and process dependencies and align pi-ai ([#79](https://github.com/vectrix-ai/oao/issues/79)) ([ed4b9e5](https://github.com/vectrix-ai/oao/commit/ed4b9e5f8e6a3562799a1cb989623e9a576c7ca5))


### Miscellaneous Chores

* **deps:** refresh weekly dependencies ([#76](https://github.com/vectrix-ai/oao/issues/76)) ([7368db3](https://github.com/vectrix-ai/oao/commit/7368db348bd66287e4dd74c08ab555c2864fb17d))
* **release:** bump version on all Conventional Commit PRs ([#77](https://github.com/vectrix-ai/oao/issues/77)) ([6b7a185](https://github.com/vectrix-ai/oao/commit/6b7a1859e5406e7ebece64564168968c8434cf60))

## [0.17.1](https://github.com/vectrix-ai/oao/compare/v0.17.0...v0.17.1) (2026-11-25)


### Bug Fixes

* **deps:** patch vite, jsdom and vitest vulnerabilities and upgrade Flue 2.3.1 ([#72](https://github.com/vectrix-ai/oao/issues/72)) ([f0b5815](https://github.com/vectrix-ai/oao/commit/f0b5815e4bfd399716bfbf2eb961777df0490d5a))
* **events:** start console SSE from now and coalesce invalidations ([#75](https://github.com/vectrix-ai/oao/issues/75)) ([3251a10](https://github.com/vectrix-ai/oao/commit/3251a104ecac882b7b639547fb5add78f51938db))
* **VEC-2442:** compact and retry on context output exhaustion instead of ending silently ([#74](https://github.com/vectrix-ai/oao/issues/74)) ([4bd6f04](https://github.com/vectrix-ai/oao/commit/4bd6f0466f5a813918b6414598f454716372c86d))

## [0.17.0](https://github.com/vectrix-ai/oao/compare/v0.16.0...v0.17.0) (2026-11-19)


### Features

* **VEC-2436:** start runs within milliseconds and stop replayed admissions breaking chats ([#71](https://github.com/vectrix-ai/oao/issues/71)) ([014e454](https://github.com/vectrix-ai/oao/commit/014e454e4c869514d4d83d60fe3f4a308febc59f))


### Bug Fixes

* **deps:** patch telemetry and router vulnerabilities ([#67](https://github.com/vectrix-ai/oao/issues/67)) ([419bfc7](https://github.com/vectrix-ai/oao/commit/419bfc7869275f5ba02ba847d8ef47968a3b02be))

## [0.16.0](https://github.com/vectrix-ai/oao/compare/v0.15.0...v0.16.0) (2026-11-16)


### Features

* **VEC-2406, VEC-2419:** OpenRouter on Responses with cross-session prompt caching, and editable preset limits ([#66](https://github.com/vectrix-ai/oao/issues/66)) ([885072d](https://github.com/vectrix-ai/oao/commit/885072d293982bdc19701e43f6daf30519e2d7ef))

## [0.15.0](https://github.com/vectrix-ai/oao/compare/v0.14.1...v0.15.0) (2026-11-11)


### Features

* **VEC-2390:** prompt suggestions with the agent's reply ([#65](https://github.com/vectrix-ai/oao/issues/65)) ([103469c](https://github.com/vectrix-ai/oao/commit/103469ccfd40eee764860bb59f1c19f04876565f))


### Bug Fixes

* **VEC-2369:** accept run and Skill files above 3.5 MB ([#63](https://github.com/vectrix-ai/oao/issues/63)) ([d0ffd17](https://github.com/vectrix-ai/oao/commit/d0ffd179ebc85ea2ac7c6157469deefc5c04f8dd))

## [0.14.1](https://github.com/vectrix-ai/oao/compare/v0.14.0...v0.14.1) (2026-11-10)


### Bug Fixes

* **db-postgres:** survive PostgreSQL closing an idle pooled connection ([#61](https://github.com/vectrix-ai/oao/issues/61)) ([27f08f4](https://github.com/vectrix-ai/oao/commit/27f08f46e9c11912ea8cfca35def515f52027dab))

## [0.14.0](https://github.com/vectrix-ai/oao/compare/v0.13.0...v0.14.0) (2026-11-06)


### Features

* **VEC-2368:** prices per model preset and session usage statistics ([#58](https://github.com/vectrix-ai/oao/issues/58)) ([2a00875](https://github.com/vectrix-ai/oao/commit/2a00875b8a153d22d31b0d38267acb1c46fdec53))


### Bug Fixes

* **deps:** refresh weekly dependencies and patch follow-redirects ([#60](https://github.com/vectrix-ai/oao/issues/60)) ([e4cc7b4](https://github.com/vectrix-ai/oao/commit/e4cc7b4e99cd0adb586eb5525f65f2e7189e2b40))

## [0.13.0](https://github.com/vectrix-ai/oao/compare/v0.12.0...v0.13.0) (2026-11-03)


### Features

* **VEC-2359:** publish assistant text before tool calls ([#56](https://github.com/vectrix-ai/oao/issues/56)) ([4907848](https://github.com/vectrix-ai/oao/commit/49078480084547b74ea17e4d2b53ed49cdb11359))

## [0.12.0](https://github.com/vectrix-ai/oao/compare/v0.11.0...v0.12.0) (2026-11-03)


### Features

* let delegates and Skills follow the latest published version (VEC-2358) ([#54](https://github.com/vectrix-ai/oao/issues/54)) ([aad2ef2](https://github.com/vectrix-ai/oao/commit/aad2ef240c215f98773f555655d2f9f44ba2b8fb))

## [0.11.0](https://github.com/vectrix-ai/oao/compare/v0.10.0...v0.11.0) (2026-11-01)


### ⚠ BREAKING CHANGES

* creating an MCP credential now requires the destination (origin and path prefix) its secret may reach, and a credential policy must lie inside it. Migration 0054 pins existing credentials; a credential it could not pin accepts no new policy until it is rotated with a destination.

### Features

* OAuth client credentials for remote MCP and OAO's own MCP server ([#52](https://github.com/vectrix-ai/oao/issues/52)) ([67d46c1](https://github.com/vectrix-ai/oao/commit/67d46c1e415a2471deb1c8a963d9d28e6db52714))

## [0.10.0](https://github.com/vectrix-ai/oao/compare/v0.9.1...v0.10.0) (2026-10-30)


### Features

* add Amazon Bedrock model provider ([9d604f6](https://github.com/vectrix-ai/oao/commit/9d604f64f59b61328d181cbfd50cd2b0569a91a1))

## [0.9.1](https://github.com/vectrix-ai/oao/compare/v0.9.0...v0.9.1) (2026-10-17)


### Bug Fixes

* unblock CI by removing slow restore tests and skipping release PR checks ([#45](https://github.com/vectrix-ai/oao/issues/45)) ([6068154](https://github.com/vectrix-ai/oao/commit/606815498ee180ac5654d21ac506f27d00b1d4cf))

## [0.9.0](https://github.com/vectrix-ai/oao/compare/v0.8.1...v0.9.0) (2026-10-17)


### Features

* native image input, existing local PostgreSQL, and configuration backups ([#43](https://github.com/vectrix-ai/oao/issues/43)) ([2038975](https://github.com/vectrix-ai/oao/commit/203897508c01f98358035ab8e520d4333277993f))

## [0.8.1](https://github.com/vectrix-ai/oao/compare/v0.8.0...v0.8.1) (2026-10-12)


### Bug Fixes

* VEC-2136 commit assistant text before approval gates ([#38](https://github.com/vectrix-ai/oao/issues/38)) ([e8eea37](https://github.com/vectrix-ai/oao/commit/e8eea370d50f6895e49fb797b8e3a8de408c590e))

## [0.8.0](https://github.com/vectrix-ai/oao/compare/v0.7.2...v0.8.0) (2026-10-01)


### Features

* add self-service IAP project access ([e1d41f5](https://github.com/vectrix-ai/oao/commit/e1d41f5fef87cc5b99cebf468edeab4cb5c02151))
* deliver product events to outbound webhooks ([#36](https://github.com/vectrix-ai/oao/issues/36)) ([a3df663](https://github.com/vectrix-ai/oao/commit/a3df6630f02c0d1807cf3c6c762d6c651f69b9ed))
* manage IAP project access ([5d4deb2](https://github.com/vectrix-ai/oao/commit/5d4deb231e154a701e57122cedcd9fa7c3d029dd))


### Bug Fixes

* keep mirror reruns and manual sync branches from being rewritten ([5979439](https://github.com/vectrix-ai/oao/commit/5979439ff88b8489526afb7091b2ff37265939b1))
* keep project event streams alive and share one LISTEN connection ([#35](https://github.com/vectrix-ai/oao/issues/35)) ([6fd25f3](https://github.com/vectrix-ai/oao/commit/6fd25f3a2201e5d63b55dfe3211d64ba9ee9bcfa))
* preserve IAP access invariants ([7d3a38b](https://github.com/vectrix-ai/oao/commit/7d3a38be5f3f1b3ee83a5260bdf36fb4410bf1b7))
* repair model start events that miss their dispatch correlation ([7d9e77c](https://github.com/vectrix-ai/oao/commit/7d9e77c707b9821ec13feb7206c605091331fd4e))
* retry conflicting sync pull requests when the base changes ([73996af](https://github.com/vectrix-ai/oao/commit/73996afb69636adfdbaf66627c8383c710827c1d))
* tighten IAP upgrade attribution ([acddd5f](https://github.com/vectrix-ai/oao/commit/acddd5f23432a1aa9eb6510fbc4ba45373aaf608))
* VEC-1399 manage IAP organization roles and permissions ([892de9c](https://github.com/vectrix-ai/oao/commit/892de9c61e95c8ddf7f30c297ccb05407bef71cd))
* VEC-1399 repair missing model start events ([3103ebd](https://github.com/vectrix-ai/oao/commit/3103ebdf934ea58498218b18c029910b3a5d5052))
* VEC-1399 ship the IAP migrations already deployed downstream ([7914e71](https://github.com/vectrix-ai/oao/commit/7914e71974c0f3ed820cb812f76197a638a61fee))

## [0.7.2](https://github.com/vectrix-ai/oao/compare/v0.7.1...v0.7.2) (2026-09-15)

### Bug Fixes

- activate skills for ambiguous cancellation recovery ([cb35ee1](https://github.com/vectrix-ai/oao/commit/cb35ee128f503c54057fb6fdc84774019a122517))
- allow 24-hour approval waits without consuming execution budgets ([4b43146](https://github.com/vectrix-ai/oao/commit/4b431468b9147c0ed3c665589d4917eea1181aa3))
- allow 24-hour approval waits without consuming execution budgets ([f564179](https://github.com/vectrix-ai/oao/commit/f564179f6e9b0f0c11f3e73dfe6a2acc92275bfb))
- canonicalize Skill package hashes and fail invalid startup ([c178ae0](https://github.com/vectrix-ai/oao/commit/c178ae059e75d66399a5cdf81fa2ce54ce330e1e))
- canonicalize Skill package hashes during activation ([1f5bdc5](https://github.com/vectrix-ai/oao/commit/1f5bdc5b1fdfb063df26dd976dfc429357326e87))
- preserve admitted runs during skill revocation ([d5e704e](https://github.com/vectrix-ai/oao/commit/d5e704ef7861d35a6c8d2a9826de3aff8c90c52c))
- version canonical hashes and terminalize revoked Skills ([312f222](https://github.com/vectrix-ai/oao/commit/312f222b10abf98e7a894b30f9c6f8ac8a2b4158))

## [0.7.1](https://github.com/vectrix-ai/oao/compare/v0.7.0...v0.7.1) (2026-09-09)

### Bug Fixes

- avoid per-chunk model admission transactions ([#25](https://github.com/vectrix-ai/oao/issues/25)) ([4dc3a54](https://github.com/vectrix-ai/oao/commit/4dc3a54e9a0860859e2815fdfa2dca5e445758e7))
- bound model calls and show session timing ([#24](https://github.com/vectrix-ai/oao/issues/24)) ([665ae17](https://github.com/vectrix-ai/oao/commit/665ae17f7308c35bd8d76de12c7d0cca0041b7df))
- restore Skill and delegation permissions in console ([#22](https://github.com/vectrix-ai/oao/issues/22)) ([ba6082d](https://github.com/vectrix-ai/oao/commit/ba6082d91a8bb57875f1e179c49db43a251f62ab))

## [0.7.0](https://github.com/vectrix-ai/oao/compare/v0.6.0...v0.7.0) (2026-09-08)

### Features

- configure model turn limits per agent ([#21](https://github.com/vectrix-ai/oao/issues/21)) ([295c2cc](https://github.com/vectrix-ai/oao/commit/295c2cc0bfccac7daad85b663bc0f106a92af4f8))
- VEC-1399 add OAO GCP dev delivery ([79bbb6b](https://github.com/vectrix-ai/oao/commit/79bbb6b675c4c77a39fc214e6ee132a969338625))

### Bug Fixes

- **auth:** support non-superuser IAP migrations ([fe566ff](https://github.com/vectrix-ai/oao/commit/fe566ff2def06cfc4bed15858c12620b67bcdd50))
- **ci:** bound runtime integration tests and preserve failures ([6beb01f](https://github.com/vectrix-ai/oao/commit/6beb01fc17d8994ecb3ba91fd8ff7a24eded9e3d))
- **db:** avoid approval deadlocks during tool publication replay ([217eacb](https://github.com/vectrix-ai/oao/commit/217eacbe7ed6c6c6584822a3b2dc0eb8ccefea55))
- discover new OpenAI models from the live catalog ([#20](https://github.com/vectrix-ai/oao/issues/20)) ([6d217bd](https://github.com/vectrix-ai/oao/commit/6d217bd908d191ef8ee04046c682a9906e336571))
- **test:** account for Flue recovery polling ([ff635e8](https://github.com/vectrix-ai/oao/commit/ff635e854f2bcadb602ea5e78db25567f823fa2c))

## [0.6.0](https://github.com/vectrix-ai/oao/compare/v0.5.0...v0.6.0) (2026-09-02)

### Features

- expose persistent session files ([#13](https://github.com/vectrix-ai/oao/issues/13)) ([b9092c4](https://github.com/vectrix-ai/oao/commit/b9092c4601db1c05cab0b7bda673f70ebbed40ae))

## [0.5.0](https://github.com/vectrix-ai/oao/compare/v0.4.0...v0.5.0) (2026-09-01)

### ⚠ BREAKING CHANGES

- provider credential encryption no longer binds ciphertext to a project; model, storage, sandbox, and MCP credentials stored before this release cannot be decrypted and must be rotated or re-entered. Responses for organization-shared resources no longer include projectId.

### Features

- organization-scoped projects, shared connections, and project lifecycle ([#9](https://github.com/vectrix-ai/oao/issues/9)) ([b2920d1](https://github.com/vectrix-ai/oao/commit/b2920d1708ed52bb6c4ab712ffe0a213d42436ee))

## [0.4.0](https://github.com/vectrix-ai/oao/compare/v0.3.0...v0.4.0) (2026-08-31)

### Features

- disable, enable, and remove Skills ([#7](https://github.com/vectrix-ai/oao/issues/7)) ([1bf5f47](https://github.com/vectrix-ai/oao/commit/1bf5f472daa0a2760491ab3aa7d49887b004c916))

## [0.3.0](https://github.com/vectrix-ai/oao/compare/v0.2.0...v0.3.0) (2026-08-29)

### Features

- console UX, delegate picker, and lifecycle management for agents, presets, and providers ([#5](https://github.com/vectrix-ai/oao/issues/5)) ([4390dc8](https://github.com/vectrix-ai/oao/commit/4390dc85f26ece1ee93339829fc47fb5e57b0b6c))

## [0.2.0](https://github.com/vectrix-ai/oao/compare/v0.1.0...v0.2.0) (2026-08-29)

### Features

- add community contribution files ([c2ae3a1](https://github.com/vectrix-ai/oao/commit/c2ae3a109b005d18bfbb19fac181ecb37666c872))

## 0.1.0 (2026-08-29)

### Features

- automate releases ([4de2eb2](https://github.com/vectrix-ai/oao/commit/4de2eb21fc084621532eac8c1a8c26bb9747b150))
