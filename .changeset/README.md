# Change files

Each Markdown file in this directory describes one change that package consumers can observe.
Quality reads them to choose the next version of the fixed group, write changelogs and prepare a release.

```sh
quality release add           # describe a change
quality release status        # show the versions the pending files produce
```

Name public packages only. The website is private and never released. See [Releasing](../CONTRIBUTING.md#releasing)
for the release flow.
