// Rebuilds data/prices.json.gz, the offline price list, from the public Azure Retail Prices API.
// Run it before a release: npm run prices
import { readFileSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';

const REGIONS = ['eastus', 'westeurope'];
const NOT_USED = /cloud ?services|expired|promo|dedicated host|reservation/i;
const FILTERS = {
    'Virtual Machines': r => r.armSkuName && !NOT_USED.test(r.productName) && !/low priority$|expired/i.test(r.skuName + r.meterName),
    'Storage': r => (/Managed Disks$/.test(r.productName) && /ZRS Disk$|LRS Disk$/.test(r.meterName))
        || (/^(Azure Premium SSD v2|Ultra Disks)$/.test(r.productName) && /Provisioned (Capacity|IOPS|Throughput)/.test(r.meterName) && !/Confidential/.test(r.meterName))
        || (/^(General Block Blob v2|Azure Data Lake Storage Gen2 Hierarchical Namespace|Premium Block Blob)$/.test(r.productName) && /Data Stored$/.test(r.meterName)),
    'SQL Database': r => !/LTR|PITR|Gen4|Premium RS|DC-?Series/i.test(r.productName) && !/Secondary|DTU Pack/.test(r.skuName),
    'SQL Managed Instance': r => /Compute Gen5|License|Storage$/.test(r.productName) && !/^\d+ vCore/.test(r.skuName),
    'Redis Cache': r => /^Azure Redis Cache/.test(r.productName),
    'Azure NetApp Files': r => /^(Standard|Premium|Ultra) Capacity$/.test(r.meterName),
    'Backup': r => /Azure VM|^Standard/.test(r.skuName),
};
const REGIONAL = ['Azure App Service', 'Functions', 'Azure Kubernetes Service', 'Container Registry', 'Redis Cache', 'Azure Cosmos DB', 'Key Vault',
    'Application Gateway', 'Azure Firewall', 'Log Analytics', 'Azure Bastion', 'Service Bus', 'Event Hubs', 'Azure Database for PostgreSQL',
    'Azure Database for MySQL', 'SQL Database', 'SQL Managed Instance', 'Virtual Network', 'VPN Gateway', 'ExpressRoute', 'API Management',
    'Azure Container Apps', 'Container Instances', 'Azure Cognitive Search', 'Backup', 'Storage', 'Virtual Machines', 'SignalR', 'Virtual WAN', 'Azure DDOS Protection', 'Azure NetApp Files', 'IoT Hub'];
const WORLDWIDE = [['Load Balancer', 'Global'], ['NAT Gateway', 'Global'], ['Virtual Network', 'Global'], ['SQL Database', 'Global'], ['SQL Managed Instance', 'Global'],
    ['Azure DNS', ''], ['Azure DNS', 'Zone 1'], ['Azure Front Door Service', 'Zone 1']];

async function fetchAll(service, region) {
    const filter = `serviceName eq '${service}' and armRegionName eq '${region}' and priceType eq 'Consumption'`;
    let url = `https://prices.azure.com/api/retail/prices?$filter=${encodeURIComponent(filter)}`;
    const rows = [];
    while (url) {
        let res;
        for (let i = 0; i < 6; i++) {
            res = await fetch(url);
            if (res.ok) { break; }
            await new Promise(r => setTimeout(r, 4000 * (i + 1)));
        }
        if (!res.ok) { throw new Error(`${service} in ${region}: ${res.status}`); }
        const page = await res.json();
        rows.push(...page.Items);
        url = page.NextPageLink;
    }
    return rows;
}

const seen = new Map();
for (const [service, region] of [...REGIONS.flatMap(r => REGIONAL.map(s => [s, r])), ...WORLDWIDE]) {
    const rows = (await fetchAll(service, region)).filter(r => !/ - Free$/.test(r.meterName) && (FILTERS[service]?.(r) ?? true));
    for (const r of rows) {
        const row = [service, region, r.productName, r.skuName, r.meterName, r.armSkuName ?? '', r.unitOfMeasure, r.retailPrice, r.tierMinimumUnits];
        seen.set(row.join('|'), row);
    }
    console.log(`${region || 'worldwide'}  ${service}: ${rows.length}`);
}
const CURRENCIES = JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).contributes.configuration
    .flatMap(s => s.properties['azureExplorer.cost.currency']?.enum ?? []).filter(c => c !== 'USD');
async function p80(currency) {
    const filter = "serviceName eq 'Storage' and armRegionName eq 'eastus' and productName eq 'Premium SSD Managed Disks' and meterName eq 'P80 LRS Disk' and priceType eq 'Consumption'";
    const res = await fetch(`https://prices.azure.com/api/retail/prices?currencyCode='${currency}'&$filter=${encodeURIComponent(filter)}`);
    return (await res.json()).Items[0].retailPrice;
}
const usd = await p80('USD');
const rates = {};
for (const c of CURRENCIES) { rates[c] = Number((await p80(c) / usd).toFixed(6)); }
console.log(rates);
const rows = [...seen.values()].sort((a, b) => a.join('|') < b.join('|') ? -1 : 1);
const file = gzipSync(JSON.stringify({ date: new Date().toISOString().slice(0, 10), regions: REGIONS, rates, rows }), { level: 9 });
writeFileSync(new URL('../data/prices.json.gz', import.meta.url), file);
console.log(`${rows.length} prices, ${Math.round(file.length / 1024)} KB`);
