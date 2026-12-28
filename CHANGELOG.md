# Changelog

All notable changes to Azure Explorer will be documented in this file.

## [0.8.0] - 2026-12-28

### Added
- "Put the changes in my files" changes sizes that come from a variable, a local, a parameter or a module
  call: in the `.tfvars` or parameter file, or in the default. When something else uses the same value, it
  shows you what, and you choose
- Setups with smaller sizes and a reservation of 1 or 3 years together

### Changed
- Each setup in the Budget tab is one line, and the one you pick opens
- Bicep: "What changes" names the settings as they are in your code, such as `sku.name`

## [0.7.0] - 2026-12-28

### Added
- Setups to choose from in the Budget tab: what you have now, the same sizes reserved for 1 or 3 years,
  the same capacity for less, smaller sizes only, the best for your budget and the cheapest one found. Each
  has its price, its sizes and what you lose
- The map shows the setup you pick, with the old and the new size, and the old price struck through. One
  click brings back what you have now
- "Must stay up": standby servers, extra copies and uptime guarantees are never cut
- "Put the changes in my files" works for Bicep too
- The processor and memory of a container on the map

### Changed
- In the Budget tab, what changes comes first and the code is folded below it

### Fixed
- Container apps in Bicep and ARM files can be suggested to stop when nobody uses them, as in Terraform

## [0.6.0] - 2026-12-27

### Added
- What your change costs: "+€34.00 since your last commit", with every resource that was added, removed
  or changed. Works with the git on your computer
- The price above each resource in the code. Click it to see the resource on the map
- "Put the changes in my files" in the Budget tab: fills the suggestion in your Terraform files and shows
  the old and the new code. Save to keep it, or undo it
- The suggestion for a budget is written as Bicep too
- A warning when you save a change that takes the project over its budget
- What each resource and the whole project cost with a reservation of 1 or 3 years

## [0.5.0] - 2026-12-27

### Added
- A budget per month: the panel writes the infrastructure that fits in it as Terraform, with what each
  change saves and what you give up for it. Worked out on your computer, without any request

### Fixed
- SQL databases and elastic pools sold by DTU: space above what the size includes is now counted. An S3
  with 1 TB in West Europe showed $147 a month and costs $318
- Zone redundancy of SQL managed instances and of Cosmos DB is now counted
- A container app or a data disk whose size has no value yet is listed as not priced, instead of being
  counted at a small default size without saying so
- Saving a file works out the prices and the budget once instead of twice

## [0.4.0] - 2026-12-25

### Added
- Two switches to hide the icons: the one in the status bar and the one above open files

### Changed
- Hover or click Azure Explorer in the status bar for a card with the total, the map, the theme and a
  switch for each option. The card stays open while you change things and replaces the menu of 0.3.0

## [0.3.0] - 2026-12-25

### Added
- Azure Explorer in the status bar: click it to open the map or change any setting, the theme included

### Changed
- Prices are in the normal text colour and the bars that show each share are blue. Green looked like
  good news, while a price is just a price; red and amber still mark findings

## [0.2.0] - 2026-12-25

### Added
- Bicep files and ARM templates, with their modules and parameter files
- An open map goes along with the file you open, and a region for code that leaves it open
- An Azure Explorer icon in the left bar, with a side view to pick a project and change every setting
- A currency menu in the panel and in the side view: 21 currencies
- A cost panel that shows the sum behind every price
- Amounts per month for things billed by use
- A menu to compare `.tfvars` files
- A button to switch the map and the panel between light and dark
- A list of findings with the fix for each, and a project page with unset variables and unread modules
- Export as SVG, a button above open files, search on the map
- An example project

### Fixed
- Prices were typed in by hand for the US East region and now come from Microsoft for your own region
- The currency setting only changed the symbol; amounts are now converted
- `count`, `for_each`, node counts, worker counts and capacity are part of the price
- Sizes set through variables, locals, `.tfvars` and modules are found
- An app is no longer charged on top of the plan it runs on
- Unknown sizes no longer fall back to the price of another size without saying so
- Security checks follow the defaults of the provider and look at the direction, access and source of a rule

### Changed
- The Terraform reader, the map, the drawing and the icon are new
- The PNG is made without a browser, so it looks the same on every computer
- VS Code 1.90 or newer is needed
- The name in the Marketplace is "Azure Explorer: Map and Cost"

### Removed
- Settings that no longer do anything: `showModuleDetails`, `network.showPrivateEndpoints`, `layout.mode`

## [0.1.0] - 2026-01-28

### Added
- Initial release
- Auto-generate `architecture.png` on saving `.tf` files
- Interactive webview with pan, zoom, and search
- Vertical layout with Azure zone grouping (Edge, DMZ, Application, Data, etc.)
- Resource details display (IP prefixes, SKUs, sizes, versions)
- Smart orthogonal connection routing
- Support for 100+ Azure resource types
- Official Microsoft Azure icons
- Click-to-navigate to source code
- Configurable output file name
- SVG fallback when PNG generation unavailable

### Supported Resource Details
- Virtual Networks: address space
- Subnets: CIDR prefixes
- NICs: private IPs
- Public IPs: allocation method, SKU
- NSGs: rule count
- VMs: size
- Storage Accounts: tier, replication
- SQL Databases: SKU, size
- AKS: Kubernetes version, SKU tier
- App Services: SKU, HTTPS
- Firewalls: SKU name/tier
- Key Vaults: SKU, retention
- And many more...
