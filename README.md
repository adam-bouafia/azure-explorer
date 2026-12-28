<p align="center">
  <img src="media/icon.png" width="128" alt="Azure Explorer icon: a bar chart between two curly braces">
</p>

<h1 align="center">Azure Explorer</h1>

<p align="center"><i>See what your Azure code builds, and what it costs.</i></p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue?style=flat-square" alt="License: MIT"></a>
  <img src="https://img.shields.io/badge/VS%20Code-1.90%2B-007acc?style=flat-square" alt="VS Code 1.90 or newer">
  <img src="https://img.shields.io/badge/Terraform-azurerm-7b42bc?style=flat-square&logo=terraform" alt="Terraform azurerm provider">
  <img src="https://img.shields.io/badge/Bicep%20and%20ARM-templates-0078d4?style=flat-square" alt="Bicep and ARM templates">
  <img src="https://img.shields.io/badge/currencies-21-2ea44f?style=flat-square" alt="21 currencies">
</p>

<p align="center">
  <b>A map of your Azure infrastructure, drawn from the Terraform, Bicep or ARM files in your
  editor:</b> networks, resources, the monthly price of each one at Microsoft's own rates, and what
  is open to the internet. No Azure login, no deployment, no telemetry.
</p>

<p align="center">
  <img src="docs/images/light.png" width="820" alt="The map of a small web shop, with the price of its Kubernetes cluster taken apart on the right">
</p>

**249** Terraform examples from HashiCorp and **1,617** Bicep and ARM files from Microsoft read
without an error · **17,004** prices built in for offline use · **21** currencies · the example above
priced and drawn in about **40 ms** offline · **226** tests. How prices are checked: [Prices](#prices).

---

## Install

Search for **Azure Explorer: Map and Cost** in the Extensions view, or run:

```bash
code --install-extension adam-bouafia.azure-explorer
```

The `.vsix` file of every version is on the
[releases page](https://github.com/adam-bouafia/azure-explorer/releases).

Then open a folder with Terraform, Bicep or ARM files and use one of these:

| Where | What |
| --- | --- |
| **The `{ }` icon in the left bar** | Pick a project, open its map, and change every setting |
| **Azure Explorer in the status bar** | Hover or click it: open or save the map, pick the theme and the currency, switch options on or off. Both this and the icon above open files can be hidden under "Icons" |
| **The same icon above an open file** | Open the map of the project that file belongs to: `.tf`, `.tfvars`, `.bicep`, `.bicepparam` or an ARM template |
| **Right-click on a file or folder** | "Show on the Azure map" |
| **Command palette** | "Azure Explorer: Show map", "Save map as PNG", "Save map as SVG" |

<p align="center">
  <img src="docs/images/menu.png" width="600" alt="The card above Azure Explorer in the status bar: total and findings, open or save the map, currency, theme, and a switch for each option">
</p>

No project at hand? Open [`example/`](example/), the shop in the picture.

---

## What it does

<p align="center">
  <img src="docs/images/receipt.png" width="270" alt="The price of a cluster, line by line">
  <img src="docs/images/findings.png" width="270" alt="The list of findings, most serious first">
</p>

- **Map**: resource groups, networks and subnets as boxes, with the resources inside them and
  the official Azure icons. Small parts such as network cards, rules and secrets are folded into
  the resource they belong to. Lines run around the resources, not through them.
- **Prices**: every resource shows its price per month and its share of the total. Click it to see
  each line, for example `3 × €0.2097 per hour × 730 hours`.
- **Currency**: 21 currencies, in the panel and in the side view, at Microsoft's own rate.
- **Budget**: fill in what you want to spend per month and choose between setups, from what you have
  now to the cheapest. The map shows the one you pick, and you get it as Terraform or Bicep. See [Budget](#budget).
- **What your change costs**: "+€34.00 since your last commit", with every resource that was added,
  removed or changed. It asks the git on your computer, and changes nothing in your repository.
- **Prices in the code**: above each resource in the editor. Click one to see it on the map. Switch
  it off under "Prices".
- **Reserved prices**: what the same setup costs when you commit to it for 1 or 3 years.
- **Things billed by use**: storage, logs and requests are listed apart and stay out of the total
  until you fill in an amount per month.
- **Findings**: databases and SSH open to the internet, passwords in the code, public storage, old
  TLS, missing tags and more. It knows the defaults of the provider, and it does not report a value
  it cannot know.
- **Real Terraform**: variables, locals, `.tfvars`, `count`, `for_each`, functions, dynamic blocks
  and local modules are worked out. Compare `prod` and `test` by picking another `.tfvars` file.
- **Real Bicep and ARM**: parameters, parameter files, variables, loops, conditions, functions,
  nested templates and local modules. Modules from a registry are read too, once Bicep has
  downloaded them (`bicep restore`).
- **Live**: save a file and the map and the total follow. Open a file of another project and an
  open map goes along. Double-click a resource to open its code.
- **Light or dark**: the panel follows VS Code, and the Light/Dark button on the toolbar switches it.
- **Pictures**: PNG or SVG, in the colours you see. `architecture.png` is renewed each time you save;
  turn that off under "Picture on save".

<p align="center">
  <img src="docs/images/dark.png" width="820" alt="The same panel in dark">
</p>

## Prices

Prices come from Microsoft's public
[Azure Retail Prices API](https://learn.microsoft.com/rest/api/cost-management/retail-prices/azure-retail-prices),
for the region in your code. They are kept for seven days. Without a connection the extension uses
its own price list, and says so.

**What the total is**: pay-as-you-go list prices for a month of 730 hours, for everything that costs
money by existing.

**Reservations** are shown next to it, never in it: per resource, and for everything together. They
come from the same API, so they need the live prices. Azure Cache for Redis can be reserved, but is not
in them yet.

**What it is not**: your invoice. Savings plans, Azure Hybrid Benefit on your
contract, free credits, taxes and negotiated prices are not in it. Neither is anything billed by use
until you fill it in.

**No guessing**: when a size, a region's price or a rule is missing, the resource says "price
unknown" and why. It is never counted as zero without telling you.

**How it was checked**: the seven priced resources of the example were calculated a second time by a
separate script, with its own queries to the live API. All seven and the total of €1,852.23 were the
same to the cent (25 December 2026, West Europe).

For Bicep, Microsoft's quickstart templates were read twice: once from the `.bicep` file and once from
the ARM template that Microsoft's compiler made of it. In 734 of 736 pairs the resources and the
total were the same. In the other two, the repository's own two files describe different resources.

**Region**: many Bicep files take the region from the resource group they are deployed to, which is
not in the code. Set it under "Prices"; until then it is priced as East US, with a note.

The built-in list has East US and West Europe. Other regions need the live prices; offline they are
priced as East US, with a note.

## Budget

<p align="center">
  <img src="docs/images/budget.png" width="820" alt="A budget of 60 euro: seven setups to choose from, and the map with the one that costs 56 euro in place of 417">
</p>

Open the **Budget** tab and fill in an amount per month. You get a list of setups to choose from, each with
its price and whether it fits. The one you pick opens and shows its sizes and what you lose:

- what you have now
- the same sizes, reserved for 1 or 3 years
- the same capacity for less
- smaller sizes only
- the best for your budget
- the best for your budget with reservations of 1 or 3 years, which often leaves room for bigger sizes
- the cheapest one found

Pick one and the map shows it, with the old and the new size, the new price in green and the old price
struck through. **Back to what you have now** brings your own infrastructure back. **Save PNG** and
**Save SVG** save the setup on the map; the picture made when you save a file is always your own code.

Below the list is what each change saves and what it costs you in return, then the code of that setup as
Terraform or Bicep: every resource that costs money, with only the lines that decide its price, the new
values in colour and the old ones behind them. The best for your budget is found in two steps:

1. **Sizes only.** Of all combinations that fit, the one that cuts the least capacity, and never below a
   quarter of what you wrote. Sizes with the same capacity for less money come along.
2. **Giving something up.** Only when sizes do not reach the budget: smaller still, burstable or Basic
   tiers, fewer copies, no standby server. Each of these says in colour what you lose.

If nothing fits, it shows the cheapest setup it found and what still costs the most.

- **What it can change**: virtual machines, scale sets, Kubernetes, App Service plans, container apps and
  instances, PostgreSQL, MySQL, SQL databases and managed instances, Redis, Cosmos DB, Service Bus, Event
  Hubs, container registries, Application Gateway and the type of Premium disks. SQL databases can
  move from vCores to DTUs, by Microsoft's rule that 100 DTUs are about one vCore.
- **What it never cuts**: firewalls, the web application firewall and the space for your data.
- **Must stay up**: tick it and standby servers, extra copies and uptime guarantees are never cut either.
- **Keep as it is** leaves a resource alone, and the rest is worked out again.
- **Put the changes in my files** (Terraform and Bicep) fills the new values in and shows the old and the new code.
  Save to keep them, or undo them. Where a size comes from a variable, a parameter or a module call, the new
  value goes there: in the `.tfvars` or parameter file, or in the default. When something else uses the same
  value, it shows you what, and you choose. What the code works out or does not allow stays as it is, and it
  says why. A default also counts for your other `.tfvars` files. **ARM templates** get the plan as a list
  of changes, without code.
- **Reservations** are bought in the Azure portal, so they change nothing in your files. Their prices are
  Microsoft's prices of today, and are not there when live prices are off. Deploy the new sizes first, then
  reserve them.
- **A warning when you save**, once, when a change takes the project over its budget.
- **It only suggests.** Nothing in your files changes until you press that button. The code does not say how
  busy a resource is, so look at its CPU and memory use before you make it smaller.
- **It stays on your computer.** The plan is made with the built-in price list. Prices of reservations are asked
  for a whole service at once, so no request says which size the plan picked, and your budget is in none. The budget
  is kept in the local storage of VS Code, not in the settings, so it is not synced and not committed.
  Each `.tfvars` or parameter file has its own.

## Privacy

- Your code stays on your computer. The only requests go to `prices.azure.com`, and hold a service
  name, a region and sometimes a machine size.
- The budget and the plan made for it are never part of a request.
- To compare with your last commit, the committed files are put in a temporary folder on your computer
  and deleted right after.
- Turn off "Use today's prices" and there are no requests at all.
- Secret values never reach the panel or the pictures. Finding a password in the code shows where it
  is, not what it is.

## Limits

- Terraform is read for the `azurerm` provider. `.tf.json` files are not read.
- Terraform modules from the registry or from git are drawn as one block, because their code is not in your
  folder. What they create is not in the total.
- Not every resource type has a price rule yet. Those without one are listed as such.
- It shows what the code says, not what is running in Azure.

## Settings

All of them are in the side view behind the `{ }` icon, and under "Azure Explorer" in the VS Code
settings. One is easier to write by hand, amounts per month for things billed by use:

```json
"azureExplorer.cost.usage": {
  "azurerm_storage_account.images": { "storage_gb": 500 },
  "azurerm_log_analytics_workspace": { "ingested_gb": 30 }
}
```

Use an address for one resource (in Bicep its symbolic name, with the module in front: `app.cache`), or a type for all of that type.

## Build and test

```bash
npm ci
npm test            # compiles, then runs the tests
npm run prices      # renews the built-in price list
npm run package     # makes the .vsix file
```

Press F5 in VS Code to try your changes in a second window.

| File | Job |
| --- | --- |
| `src/hcl.ts`, `src/terraform.ts` | Read the code and work out its values |
| `src/bicep.ts`, `src/armjson.ts`, `src/deployment.ts` | The same for Bicep and ARM |
| `src/armtypes.ts` | Which Bicep and ARM types match which Terraform types |
| `src/pricing/` | Price rules, the price list, the sums, the budget |
| `src/git.ts`, `src/edit.ts`, `src/lens.ts` | The last commit, the changes in your files, the prices in the code |
| `src/security.ts` | Findings and tags |
| `src/graph.ts`, `src/layout.ts`, `src/render.ts` | What is on the map, where, and how it is drawn |
| `src/extension.ts`, `media/` | VS Code, the panel and the side view |

To add a price, add a rule to `src/pricing/rules.ts` and a case to `test/cost.test.js`.

GitHub runs the tests on Linux and Windows for every change, and on macOS once a week. To release, set the version in
`package.json`, describe it in `CHANGELOG.md` and push a tag with the same number, such as `v0.2.0`:
the tests run again, then the Marketplace and the releases page get the new version.

## Support Azure Explorer

It is free and open source. If it saved you a surprise on the bill, a voluntary donation keeps it
moving: **[paypal.me/AdamBouafia](https://paypal.me/AdamBouafia)**. A donation unlocks nothing.

## Links

- [Changelog](CHANGELOG.md) · [Example project](example/)
- Author: [Adam Bouafia](https://adam-bouafia.github.io) ·
  [GitHub](https://github.com/adam-bouafia) ·
  [LinkedIn](https://www.linkedin.com/in/adam-bouafia/)

## License

MIT. See [`LICENSE`](LICENSE). The Azure icons are Microsoft's, used under their
[terms for architecture diagrams](https://learn.microsoft.com/azure/architecture/icons/). The Barlow
typeface is under the [SIL Open Font License](media/fonts/OFL.txt). PNG files are made with
[resvg](https://github.com/linebender/resvg) (MPL-2.0).

The idea and the first version come from
[Azure Terraform Diagram](https://github.com/sergeyitaly/azure-terraform-diagram) (MIT).

Azure is a trademark of Microsoft, Terraform is a trademark of HashiCorp. This project belongs to
neither.

<p align="center"><i>The cheapest resource is the one you noticed before apply.</i></p>
