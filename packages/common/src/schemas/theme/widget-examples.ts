/** Complete widgets with a source of their own, written only with blocks. The guide shows them and a test checks them. */
export const widgetExamples = {
  'disk-space': {
    'widget.json': `{
  "api": 1,
  "id": "disk-space",
  "name": "Disk space",
  "version": "1.0.0",
  "icon": "disk",
  "sizes": ["bar", "small"],
  "data": ["storage.percent", "storage.free", "storage.total"]
}`,
    'template.html': `<if data="widget.size" is="bar">Disk {storage.percent}</if>
<if data="widget.size" is="small">
  <part name="widget.header" icon="disk">Disk</part>
  <part name="gauge" kind="fill" value="{storage.percent}" label="Used" warning="above 85" error="above 95"/>
  <part name="widget.foot"><part name="value" value="{storage.free}" detail="free of {storage.total}"/></part>
</if>
`,
  },
  'power-price': {
    'widget.json': `{
  "api": 1,
  "id": "power-price",
  "name": "Power price",
  "version": "1.0.0",
  "description": "The price of power hour by hour, and when it is lowest.",
  "icon": "power",
  "tint": "yellow",
  "sizes": ["bar", "small", "medium", "large"],
  "source": {
    "address": "https://api.example.com/v1/prices/today",
    "every": 1800,
    "lists": {
      "hours": {
        "from": "data",
        "limit": 24,
        "fields": {
          "at": { "type": "hour", "from": "start" },
          "price": { "type": "number", "from": "cents" }
        }
      }
    },
    "picks": {
      "price": { "list": "hours", "field": "price", "pick": "now" },
      "best": { "list": "hours", "field": "at", "pick": "lowest", "by": "price" },
      "lowest": { "list": "hours", "field": "price", "pick": "lowest" },
      "highest": { "list": "hours", "field": "price", "pick": "highest" }
    }
  }
}`,
    'template.html': `<if data="widget.size" is="bar"><span>Power {own.price} ct</span></if>
<if data="widget.size" is="small">
  <part name="widget.header" icon="power">Power price</part>
  <part name="value" value="{own.price}" unit="ct" detail="Cheapest at {own.best}" />
  <part name="chart" kind="bars" items="own.hours" value="{price}" label="{at}" marked="now" success="below 13" warning="above 12" error="above 21" />
</if>
<if data="widget.size" is="medium">
  <part name="widget.header" icon="power" detail="Cheapest at {own.best}">Power price</part>
  <part name="group">
    <part name="value" value="{own.price}" unit="ct" />
    <if data="own.price" below="13"><part name="status" tone="success">Good time</part></if>
    <if data="own.price" above="21"><part name="status" tone="error">Better wait</part></if>
  </part>
  <part name="chart" kind="bars" items="own.hours" value="{price}" label="{at}" marked="now" success="below 13" warning="above 12" error="above 21" />
</if>
<if data="widget.size" is="large">
  <part name="widget.header" icon="power" detail="Cheapest at {own.best}">Power price</part>
  <part name="group">
    <part name="value" value="{own.price}" unit="ct" />
    <if data="own.price" below="13"><part name="status" tone="success">Good time</part></if>
    <if data="own.price" above="21"><part name="status" tone="error">Better wait</part></if>
  </part>
  <part name="chart" kind="bars" items="own.hours" value="{price}" label="{at}" marked="now" success="below 13" warning="above 12" error="above 21" />
  <part name="widget.foot">
    <part name="fact" label="Lowest today">{own.lowest} ct</part>
    <part name="fact" label="Highest today">{own.highest} ct</part>
  </part>
</if>
`,
  },
  solar: {
    'widget.json': `{
  "api": 1,
  "id": "solar",
  "name": "Solar",
  "version": "1.0.0",
  "description": "What the solar panels give now and gave today.",
  "icon": "sun",
  "tint": "yellow",
  "sizes": ["bar", "small"],
  "source": {
    "app": "home-assistant",
    "path": "/api/states/sensor.solar",
    "every": 60,
    "secret": { "label": "Access token", "header": "Authorization", "before": "Bearer " },
    "values": {
      "now": { "type": "number", "from": "attributes.kilowatts" },
      "share": { "type": "percent", "from": "attributes.share" },
      "today": { "type": "number", "from": "attributes.today" }
    }
  }
}`,
    'template.html': `<if data="widget.size" is="bar"><span>Solar {own.now} kW</span></if>
<if data="widget.size" is="small">
  <part name="widget.header" icon="sun">Solar</part>
  <part name="gauge" kind="arc" value="{own.share}" label="Of what the panels can give">
    <part name="value" value="{own.now}" unit="kW" />
  </part>
  <part name="widget.foot">
    <part name="group" kind="apart">
      <part name="line">{own.today} kWh today</part>
      <part name="line">{own.share}</part>
    </part>
  </part>
</if>
`,
  },
} as const;
