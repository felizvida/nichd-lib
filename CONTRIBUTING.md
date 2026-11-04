# Contributing

Open an issue describing the behavior and a synthetic reproduction. Do not attach institutional data, personnel records, credentials, private URLs, or deployment logs. Use fictional names and placeholder identifiers in new tests.

For changes, preserve source observations and explicit review decisions. Add regression coverage for changed counting, identity, versioning, authorization, or spending behavior. Keep algorithmic claims separate from scientific acceptance.

```bash
npm ci
npm run lint
npm test
npm run build
npx playwright install chromium
npm run test:browser
python3 -m unittest discover -s tests -p 'test_*.py'
npm run check:public
gitleaks git --redact
```

The public-file check inspects tracked files. Stage proposed files locally before running it, inspect the staged diff, and run secret scanning before pushing. Runtime outputs and datasets must remain ignored. Browser screenshots committed to documentation must show synthetic fixtures only.

Keep dependency updates focused and test them independently. Never commit `.env`, databases, collected publications, real directory exports, build outputs, or provider responses. See [SECURITY.md](SECURITY.md) for security reports.
