# Capster

Capster hides sponsored cards in free-tier Capy conversations, both inline and above the message composer. It starts enabled. Click its toolbar logo to switch between a **green outline** (hide ads) and a **red outline** (show ads). The switch takes effect across open `capy.ai` tabs and remembers your choice in the browser profile.

The repository also builds an **evil twin**, `Evil Capster` (`dist/capster-evil-*.zip`): the same policy machine, but the compiled policy is inverted — it leaves ad requests alone and clones every sponsored card it finds instead of hiding them. It is verified on Chromium in CI and is a development artifact; it is not part of the release distribution.