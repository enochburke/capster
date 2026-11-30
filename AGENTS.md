# Testing

Use end-to-end tests only. Install the release ZIP in a real browser and exercise Capster through its normal entry points. Unit tests, isolated component tests, and tests that substitute mocks for browser APIs are prohibited in this repository.

Run the browser suite in pull request CI. Use the same ZIPs for verification and distribution.

# Versioning

Keep the three-part base in `VERSION`. The fourth part counts first-parent commits since the merge introducing that file. Build from full Git history and publish the same ZIPs that passed browser CI.
