import { afterEach, describe, expect, it, vi } from 'vitest';
import {createRequire} from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
const require=createRequire(import.meta.url),native=require('../../../../bin/woocommerce-business-api.cjs'),contracts=require('../../../../bin/woocommerce-api-contracts.cjs'),adapter=require('../../../../bin/direct-commerce-mcp-server.cjs');
const {AjvJsonSchemaValidator}=require('@modelcontextprotocol/sdk/validation/ajv'),{withRequestSignal}=require('../../../../bin/commerce-request-context.cjs');
const evidence=JSON.parse(fs.readFileSync(path.resolve(__dirname,'../../../fixtures/connectors/official-contracts/woocommerce-20261001.json'),'utf8'));
const config=()=>({provider:'woocommerce',metadata:{store_url:'https://shop.example.com/store'},credentials:{consumer_key:'ck_'+'a'.repeat(40),consumer_secret:'cs_'+'b'.repeat(40)}});
const owners={base:adapter.woocommerceBase},response=(data:unknown,status=200,headers={})=>new Response(JSON.stringify(data),{status,headers:{'content-type':'application/json',...headers}});
afterEach(()=>{vi.unstubAllGlobals();vi.restoreAllMocks();});
// Independent cases protect merchant catalog/fulfillment, source-version gaps,
// root-array replacement, batch partial results, pagination and failure/no replay.
describe('WooCommerce published merchant API contracts',()=>{
  it('describes reviewed fixed routes and every published writable resource field with valid schemas',()=>{
    const actions=native.actionsFor(config()),v=new AjvJsonSchemaValidator();expect(Object.keys(actions)).toHaveLength(132);expect(evidence.release).toBe('11.1.2');
    for(const row of evidence.inventory){const name=row.method+' '+row.path,s=actions[name];expect(s.risk).toBe(row.risk);expect(()=>v.getValidator(s.input_schema)).not.toThrow();
      if(row.resource&&['POST','PUT'].includes(row.method)&&row.response_kind!=='batch'&&!row.path.endsWith('/locations')){
        const expected=Object.entries(evidence.schemas[row.resource].properties).filter(([,s]:any)=>!s.readonly).map(([k])=>k);for(const key of expected)expect(s.input_schema.properties.body.properties).toHaveProperty(key);
      }
    }
    expect(actions['POST /orders/{id}/actions/send_email'].risk).toBe('H');expect(actions['POST /products/batch'].risk).toBe('D');expect(actions['PUT /system_status/tools/{id}']).toBeUndefined();expect(actions['POST /paypal-buttons/create-order']).toBeUndefined();
    expect(actions['PUT /products/{id}'].input_schema.properties.body.properties.id).toBeUndefined();expect(actions['PUT /orders/{id}'].input_schema.properties.body.properties.line_items.items.properties.id).toBeTruthy();
    expect(actions['GET /orders'].input_schema.properties.query.properties.context).toMatchObject({type:'string',enum:['view','edit']});expect(actions['PUT /products/{id}'].input_schema.properties.body.properties.stock_quantity.type).toBe('number');
    const original=native.actionsFor;vi.spyOn(native,'actionsFor').mockReturnValue({});expect(native.actionsFor()['PUT /products/{id}']).toBeUndefined();expect(original()['PUT /products/{id}']).toBeTruthy();
  });
  it('checks the store refund contract before submitting a quantity-only refund, and keeps explicit amount refunds usable',async()=>{
    const action='POST /orders/{order_id}/refunds',path={order_id:723};
    const body={compute_totals:true,line_items:[{id:449,quantity:1}],api_refund:false,api_restock:false};
    const fetch=vi.fn()
      .mockResolvedValueOnce(response({endpoints:[{methods:['POST'],args:{amount:{type:'string'}}}]}))
      .mockResolvedValueOnce(response({endpoints:[{methods:['POST'],args:{compute_totals:{type:'boolean'}}}]}))
      .mockResolvedValueOnce(response({id:91,amount:'11.00',refunded_payment:false},201))
      .mockResolvedValueOnce(response({id:92,amount:'5.00',refunded_payment:false},201));
    vi.stubGlobal('fetch',fetch);
    await expect(native.execute(config(),action,{path,body},owners)).rejects.toMatchObject({code:'E_BAD_INPUT'});
    expect(fetch.mock.calls.map(([,init])=>init.method)).toEqual(['OPTIONS']);
    for(const line_items of [[{id:449,quantity:0}],[{id:449,quantity:1},{id:449,quantity:2}]]){
      await expect(native.execute(config(),action,{path,body:{...body,line_items}},owners)).rejects.toMatchObject({code:'E_BAD_INPUT'});
    }
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(await native.execute(config(),action,{path,body},owners)).toMatchObject({status:'acknowledged',data:{id:91,amount:'11.00'}});
    expect(JSON.parse(fetch.mock.calls[2][1].body)).toEqual(body);
    expect(await native.execute(config(),action,{path,body:{amount:'5.00',api_refund:false}},owners)).toMatchObject({data:{id:92}});
    expect(fetch.mock.calls.map(([,init])=>init.method)).toEqual(['OPTIONS','OPTIONS','POST','POST']);
  });
  it('protects versioned product updates from silently ignoring submitted fields',async()=>{
    const action='PUT /products/{id}',path={id:42},body={mpn:'B12',customs_commodity_code:'0901210010',customs_country_of_origin:null};
    const args={mpn:{type:'string'},customs_commodity_code:{type:['string','null']},customs_country_of_origin:{type:['string','null']}};
    const fetch=vi.fn()
      .mockResolvedValueOnce(response({endpoints:[{methods:['GET'],args}]}))
      .mockResolvedValueOnce(response({endpoints:[{methods:['POST','PUT','PATCH'],args}]}))
      .mockResolvedValueOnce(response({id:42,...body}));
    vi.stubGlobal('fetch',fetch);
    await expect(native.execute(config(),action,{path,body},owners)).rejects.toMatchObject({code:'E_BAD_INPUT'});
    expect(fetch.mock.calls.map(([,init])=>init.method)).toEqual(['OPTIONS']);
    expect(await native.execute(config(),action,{path,body},owners)).toMatchObject({status:'acknowledged',data:{id:42,...body}});
    expect(JSON.parse(fetch.mock.calls[2][1].body)).toEqual(body);
  });
  it('checks versioned fields through legacy aliases and preserves their successful result shape',async()=>{
    const refund={compute_totals:true,line_items:[{id:'449',quantity:1}],api_refund:false};
    const fetch=vi.fn()
      .mockResolvedValueOnce(response({endpoints:[{methods:['POST'],args:{amount:{type:'string'}}}]}))
      .mockResolvedValueOnce(response({endpoints:[{methods:['POST'],args:{compute_totals:{type:'boolean'}}}]}))
      .mockResolvedValueOnce(response({id:91,amount:'11.00',refunded_payment:false}))
      .mockResolvedValueOnce(response({endpoints:[{methods:['PUT'],args:{mpn:{type:'string'}}}]}))
      .mockResolvedValueOnce(response({id:42,mpn:'B12'}));
    vi.stubGlobal('fetch',fetch);
    await expect(adapter.executeWooCommerce(config(),'refunds.create',{order_id:'723',body:refund})).rejects.toMatchObject({code:'E_BAD_INPUT'});
    await expect(adapter.executeWooCommerce(config(),'refunds.create',{order_id:'723',body:{...refund,compute_totals:'true'}})).rejects.toMatchObject({code:'E_BAD_INPUT'});
    await expect(adapter.executeWooCommerce(config(),'products.update',{id:'0x2a',body:{mpn:'B12'}})).rejects.toMatchObject({code:'E_BAD_INPUT'});
    expect(fetch.mock.calls.map(([,init])=>init.method)).toEqual(['OPTIONS']);
    expect(await adapter.executeWooCommerce(config(),'refunds.create',{order_id:'723',body:refund})).toEqual({id:91,amount:'11.00',refunded_payment:false});
    expect(await adapter.executeWooCommerce(config(),'products.update',{id:'42',body:{mpn:'B12'}})).toEqual({id:42,mpn:'B12'});
    expect(fetch.mock.calls.map(([,init])=>init.method)).toEqual(['OPTIONS','OPTIONS','POST','OPTIONS','PUT']);
  });
  it('checks COGS on both sides of a mixed variation batch before sending any writes',async()=>{
    const cogs={cost_of_goods_sold:{values:[{defined_value:4.25}],defined_value_is_additive:false}};
    const body={create:[{regular_price:'10.00',...cogs}],update:[{id:17,cost_of_goods_sold:{values:[]}}]};
    const args={cost_of_goods_sold:{type:'object'}};
    const create=response({endpoints:[{methods:['POST'],args}]});
    const fetch=vi.fn()
      .mockResolvedValueOnce(create.clone())
      .mockResolvedValueOnce(response({endpoints:[{methods:['PUT'],args:{}}]}))
      .mockResolvedValueOnce(create)
      .mockResolvedValueOnce(response({endpoints:[{methods:['PUT'],args}]}))
      .mockResolvedValueOnce(response({create:[{id:19,...cogs}],update:[{id:17,cost_of_goods_sold:{total_value:0}}]}));
    vi.stubGlobal('fetch',fetch);
    const save=()=>native.execute(config(),'POST /products/{product_id}/variations/batch',{path:{product_id:42},body},owners);
    await expect(save()).rejects.toMatchObject({code:'E_BAD_INPUT'});
    expect(fetch.mock.calls.map(([,init])=>init.method)).toEqual(['OPTIONS','OPTIONS']);
    expect(await save()).toMatchObject({status:'acknowledged',data:{create:[{id:19}],update:[{id:17}]}});
    expect(JSON.parse(fetch.mock.calls[4][1].body)).toEqual(body);
  });
  it('keeps an unconfirmed payment or zero refund visible without reporting a completed refund or retrying',async()=>{
    const execute=()=>native.execute(config(),'POST /orders/{order_id}/refunds',{path:{order_id:723},
      body:{compute_totals:true,api_refund:true,line_items:[{id:449,quantity:1}]}},owners);
    const capability=()=>response({endpoints:[{methods:['POST'],args:{compute_totals:{type:'boolean'}}}]});
    const fetch=vi.fn().mockResolvedValueOnce(capability()).mockResolvedValueOnce(response({id:91,amount:'11.00',refunded_payment:false}))
      .mockResolvedValueOnce(capability()).mockResolvedValueOnce(response({id:92,amount:'0.00',refunded_payment:true}));
    vi.stubGlobal('fetch',fetch);
    for(const id of [91,92])expect(await execute()).toMatchObject({status:'partial_or_failed',data:{id}});
    expect(fetch.mock.calls.map(([,init])=>init.method)).toEqual(['OPTIONS','POST','OPTIONS','POST']);
  });
  it('makes the 20 proactive merchant methods available only to the enabled store and never advertises webhooks',()=>{
    const off=config(),on={...off,credentials:{...off.credentials,merchant_management_store:off.metadata.store_url}};
    const base=native.actionsFor(off),enabled=native.actionsFor(on);
    const added=Object.keys(enabled).filter(name=>!Object.hasOwn(base,name));
    const expected=[
      'GET /orders/{order_id}/fulfillments','POST /orders/{order_id}/fulfillments','GET /orders/{order_id}/fulfillments/lookup',
      'GET /orders/{order_id}/fulfillments/{fulfillment_id}','PUT /orders/{order_id}/fulfillments/{fulfillment_id}','DELETE /orders/{order_id}/fulfillments/{fulfillment_id}',
      'GET /orders/{order_id}/fulfillments/{fulfillment_id}/metadata','PUT /orders/{order_id}/fulfillments/{fulfillment_id}/metadata','DELETE /orders/{order_id}/fulfillments/{fulfillment_id}/metadata',
      'GET /settings','GET /settings/{group_id}','GET /settings/{group_id}/{id}','PUT /settings/{group_id}/{id}','POST /settings/{group_id}/batch',
      'GET /payment_gateways','GET /payment_gateways/{id}','PUT /payment_gateways/{id}',
      'GET /system_status/tools','GET /system_status/tools/{id}','PUT /system_status/tools/{id}',
    ];
    expect(added.toSorted()).toEqual(expected.toSorted());
    const v=new AjvJsonSchemaValidator();for(const name of added)expect(()=>v.getValidator(enabled[name].input_schema)).not.toThrow();
    expect(Object.keys(enabled).some(name=>name.includes('/webhooks'))).toBe(false);
    expect(Object.keys(native.actionsFor(off))).toEqual(Object.keys(base));
  });
  it('fails closed before dispatch for disabled administration, secret access and dangerous maintenance',async()=>{
    const off=config(),on={...off,credentials:{...off.credentials,merchant_management_store:off.metadata.store_url}},fetch=vi.fn();
    vi.stubGlobal('fetch',fetch);
    await expect(native.execute(off,'GET /payment_gateways',{},owners)).rejects.toMatchObject({code:'E_BAD_INPUT'});
    await expect(native.execute(on,'GET /settings/{group_id}/{id}',{path:{group_id:'general',id:'plugin_api_key'}},owners)).rejects.toMatchObject({code:'E_BAD_INPUT'});
    await expect(native.execute(on,'PUT /payment_gateways/{id}',{path:{id:'stripe'},body:{settings:{secret_key:'new'}}},owners)).rejects.toMatchObject({code:'E_BAD_INPUT'});
    await expect(native.execute(on,'PUT /system_status/tools/{id}',{path:{id:'delete_taxes'},body:{confirm:true}},owners)).rejects.toMatchObject({code:'E_BAD_INPUT'});
    expect(fetch).not.toHaveBeenCalled();
  });
  it('projects gateway and settings results without releasing plugin secrets or misreporting partial changes',async()=>{
    const on=config();Object.assign(on.credentials,{merchant_management_store:on.metadata.store_url});
    const fetch=vi.fn().mockResolvedValueOnce(response([{id:'stripe',title:'Card',enabled:true,settings:{secret_key:{value:'vendor-secret'}}}]))
      .mockResolvedValueOnce(response([{id:'woocommerce_calc_taxes',group_id:'general',type:'checkbox',value:'yes'},{id:'plugin_api_key',type:'password',value:'vendor-secret'}]))
      .mockResolvedValueOnce(response({update:[{id:'woocommerce_calc_taxes',group_id:'general',type:'checkbox',value:'yes'},{id:'woocommerce_currency_pos',error:{code:'invalid',message:'vendor-secret',data:{status:400}}}]}));
    vi.stubGlobal('fetch',fetch);
    expect((await native.execute(on,'GET /payment_gateways',{},owners)).data).toEqual([{id:'stripe',title:'Card',enabled:true}]);
    expect((await native.execute(on,'GET /settings/{group_id}',{path:{group_id:'general'}},owners)).data).toEqual([{id:'woocommerce_calc_taxes',group_id:'general',type:'checkbox',value:'yes'}]);
    const body={update:[{id:'woocommerce_calc_taxes',value:'yes'},{id:'woocommerce_currency_pos',value:'left'}]};
    const result=await native.execute(on,'POST /settings/{group_id}/batch',{path:{group_id:'general'},body},owners);
    expect(result).toMatchObject({status:'partial_or_failed',data:{update:[{id:'woocommerce_calc_taxes'},{id:'woocommerce_currency_pos',error:{code:'invalid',data:{status:400}}}]}});
    expect(JSON.stringify(result)).not.toContain('vendor-secret');
    expect(JSON.parse(fetch.mock.calls[2][1].body)).toEqual(body);
  });
  it('manages one fulfillment and its tracking without overwriting unrelated metadata or sending implicit notifications',async()=>{
    const on=config();Object.assign(on.credentials,{merchant_management_store:on.metadata.store_url});
    const base='https://shop.example.com/store/wp-json/wc/v3/orders/723/fulfillments';
    const path={order_id:723},selected={...path,fulfillment_id:9};
    const items={key:'_items',value:[{item_id:449,qty:2}]};
    const tracking={key:'_tracking_number',value:'TRK123'};
    const carrier={key:'_shipment_provider',value:'ups'};
    let record:any=null,featureEnabled=false;
    const fetch=vi.fn(async(raw:string,init:RequestInit)=>{
      const url=new URL(raw);
      if(!featureEnabled)return response({code:'rest_no_route',message:'store is private',data:{status:404}},404);
      if(url.href===base&&init.method==='GET')return response(record?[record]:[]);
      if(url.href===base&&init.method==='POST'){
        const submitted=JSON.parse(String(init.body));
        if(submitted.status!=='unfulfilled')return response({code:'invalid_status',message:'Invalid fulfillment status.',data:{status:400}},400);
        record={id:9,entity_type:'WC_Order',entity_id:'723',is_fulfilled:false,...submitted};
        return response(record,201);
      }
      if(url.href===base+'/lookup?tracking_number=TRK123')return response({tracking_number:'TRK123',shipping_provider:'ups',tracking_url:'https://carrier.example.com/track/TRK123'});
      if(url.href===base+'/lookup?tracking_number=unknown-42')return response([]);
      if(url.href===base+'/9/metadata'){
        if(init.method==='GET')return response(record.meta_data);
        if(init.method==='PUT')record.meta_data=JSON.parse(String(init.body)).meta_data;
        if(init.method==='DELETE')record.meta_data=record.meta_data.filter((entry:any)=>entry.key!==JSON.parse(String(init.body)).meta_key);
        return response(record.meta_data);
      }
      if(url.href===base+'/9'&&init.method==='GET')return response(record);
      if(url.href===base+'/9?notify_customer=true'&&init.method==='PUT'){
        Object.assign(record,JSON.parse(String(init.body)));return response(record);
      }
      if(url.href===base+'/9'&&init.method==='DELETE'){record=null;return response({message:'Deleted'});}
      throw new Error('Unexpected WooCommerce operation');
    });
    vi.stubGlobal('fetch',fetch);
    const add=(method:string,suffix='',params:Record<string,unknown>={})=>native.execute(on,method+' /orders/{order_id}/fulfillments'+suffix,{path:suffix.includes('{fulfillment_id}')?selected:path,...params},owners);
    const item='/{fulfillment_id}',meta=item+'/metadata';
    await expect(add('GET')).rejects.toThrow('does not offer the requested merchant action');
    featureEnabled=true;
    expect(await add('GET')).toEqual({data:[]});
    expect(await add('POST','',{body:{meta_data:[items,tracking]}})).toMatchObject({status:'acknowledged',data:{id:9,meta_data:[items,tracking]}});
    expect(await add('GET','/lookup',{query:{tracking_number:'TRK123'}})).toMatchObject({data:{shipping_provider:'ups'}});
    expect(await add('GET','/lookup',{query:{tracking_number:'unknown-42'}})).toEqual({data:{tracking_number:'UNKNOWN42',shipping_provider:'',tracking_url:''}});
    expect(await add('GET',item)).toMatchObject({data:{id:9,entity_id:'723'}});
    expect(await add('GET',meta)).toEqual({data:[items,tracking]});
    await expect(add('PUT',meta,{body:{meta_data:[items,carrier]}})).rejects.toThrow('keep all existing keys');
    expect(record.meta_data).toEqual([items,tracking]);
    expect(await add('PUT',meta,{body:{meta_data:[items,tracking,carrier]}})).toMatchObject({data:[items,tracking,carrier]});
    expect(await add('PUT',item,{query:{notify_customer:true},body:{is_fulfilled:true,meta_data:[items,tracking,carrier]}})).toMatchObject({data:{is_fulfilled:true}});
    expect(await add('DELETE',meta,{body:{meta_key:carrier.key}})).toMatchObject({data:[items,tracking]});
    expect(await add('DELETE',item)).toMatchObject({status:'acknowledged'});
    expect(await add('GET')).toEqual({data:[]});
    expect(fetch.mock.calls.filter(([url])=>url.includes('notify_customer'))).toHaveLength(1);
    expect(fetch.mock.calls.filter(([url,init])=>url.endsWith('/metadata')&&init.method==='PUT')).toHaveLength(1);
  });
  it('checks single-setting, gateway and safe maintenance acknowledgements with no automatic replay',async()=>{
    const on=config();Object.assign(on.credentials,{merchant_management_store:on.metadata.store_url});
    const fetch=vi.fn(async(raw:string,init:RequestInit)=>{
      const {pathname}=new URL(raw);
      if(pathname.endsWith('/settings'))return response([{id:'general',label:'General'},{id:'unknown-plugin'}]);
      if(pathname.endsWith('/settings/general/woocommerce_calc_taxes'))return response({id:'woocommerce_calc_taxes',group_id:'general',type:'checkbox',value:init.method==='PUT'?'no':'yes'});
      if(pathname.endsWith('/payment_gateways/cod'))return response({id:'cod',enabled:init.method==='GET',settings:{webhook_secret:{value:'secret'}}});
      if(pathname.endsWith('/system_status/tools'))return response([{id:'clear_transients',name:'Clear transients'},{id:'delete_taxes',name:'Delete tax rates'}]);
      if(pathname.endsWith('/system_status/tools/clear_transients'))return response({id:'clear_transients',name:'Clear transients',...(init.method==='PUT'?{success:false,message:'local diagnosis'}:{})});
      throw new Error('Unexpected WooCommerce operation');
    });
    vi.stubGlobal('fetch',fetch);
    const execute=(name:string,p:Record<string,unknown>={})=>native.execute(on,name,p,owners);
    expect(await execute('GET /settings')).toEqual({data:[{id:'general',label:'General'}]});
    const path={group_id:'general',id:'woocommerce_calc_taxes'};
    expect(await execute('GET /settings/{group_id}/{id}',{path})).toMatchObject({data:{value:'yes'}});
    expect(await execute('PUT /settings/{group_id}/{id}',{path,body:{value:'no'}})).toMatchObject({status:'acknowledged',data:{value:'no'}});
    expect(await execute('GET /payment_gateways/{id}',{path:{id:'cod'}})).toEqual({data:{id:'cod',enabled:true}});
    expect(await execute('PUT /payment_gateways/{id}',{path:{id:'cod'},body:{enabled:false}})).toEqual({status:'acknowledged',data:{id:'cod',enabled:false}});
    expect(await execute('GET /system_status/tools')).toEqual({data:[{id:'clear_transients',name:'Clear transients'}]});
    const tool={id:'clear_transients'};
    expect(await execute('GET /system_status/tools/{id}',{path:tool})).toMatchObject({data:{id:tool.id}});
    await expect(execute('PUT /system_status/tools/{id}',{path:tool,body:{confirm:true}})).rejects.toThrow('did not complete the maintenance action');
    expect(fetch.mock.calls.filter(([url,init])=>url.endsWith('/clear_transients')&&init.method==='PUT')).toHaveLength(1);
  });
  it.each([
    {title:'Cash'}, {description:''}, {order:0}, {enabled:false},
  ])('requires the requested gateway fields before acknowledging a merchant write (%j)',async body=>{
    const on=config();Object.assign(on.credentials,{merchant_management_store:on.metadata.store_url});
    const previous={id:'cod',enabled:true,title:'Old',description:'Old',order:'2'};
    const fetch=vi.fn()
      .mockResolvedValueOnce(response(previous))
      .mockResolvedValueOnce(response({...previous,...body,...('order' in body?{order:'0'}:{})}));
    vi.stubGlobal('fetch',fetch);
    const update=()=>native.execute(on,'PUT /payment_gateways/{id}',{path:{id:'cod'},body},owners);
    await expect(update()).rejects.toMatchObject({code:'E_TOOL_CALL_UPSTREAM'});
    await expect(update()).resolves.toMatchObject({status:'acknowledged'});
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it.each(['tracking','items','status'])('requires the requested fulfillment values before acknowledging a merchant write (%s)',async field=>{
    const on=config();Object.assign(on.credentials,{merchant_management_store:on.metadata.store_url});
    const items=[{item_id:9,qty:2},{item_id:4,qty:1}];
    const requested=[{key:'_items',value:items},{key:'_tracking_number',value:'NEW'},{key:'_date_fulfilled',value:'2026-11-29 01:02:03'}];
    const previous=[
      {key:'_date_fulfilled',value:'2026-11-29T01:02:03Z'},
      {key:'_tracking_number',value:field==='tracking'?'OLD':'NEW'},
      {key:'_items',value:field==='items'?[{item_id:9,qty:1},items[1]]:items},
    ];
    const full=field==='status', action='PUT /orders/{order_id}/fulfillments/{fulfillment_id}'+(full?'':'/metadata');
    const record=(meta_data:unknown,status:string)=>({id:5,entity_type:'WC_Order',entity_id:'3',meta_data,status});
    let updated=false;
    const fetch=vi.fn(async(_url:string,init:RequestInit)=>{
      if(init.method==='GET')return response(previous);
      if(!updated)return response(full?record(previous,'unfulfilled'):previous);
      const returned=[previous[0],requested[1],{key:'_items',value:[{item_id:'4',qty:'1'},items[0]]}];
      return response(full?record(returned,'fulfilled'):returned);
    });
    vi.stubGlobal('fetch',fetch);
    const update=()=>native.execute(on,action,{path:{order_id:3,fulfillment_id:5},body:{meta_data:requested,...(full?{status:'fulfilled'}:{})}},owners);
    await expect(update()).rejects.toMatchObject({code:'E_TOOL_CALL_UPSTREAM'});
    updated=true;
    await expect(update()).resolves.toMatchObject({status:'acknowledged'});
    expect(fetch.mock.calls.filter(([,init])=>init.method==='PUT')).toHaveLength(2);
  });
  it('preserves current product fields and full nested order edits on the bound store',async()=>{
    const fetch=vi.fn().mockResolvedValueOnce(response({id:42,name:'Linen',global_unique_id:'0012345678905'})).mockResolvedValueOnce(response({id:723,billing:{email:'buyer@example.invalid'},shipping:{address_1:'Example Street'},customer_note:'error is a merchant word',line_items:[{id:449,quantity:2}]}));vi.stubGlobal('fetch',fetch);
    const product={name:'Linen',global_unique_id:'0012345678905',brands:[{id:7}],regular_price:'19.95',stock_quantity:0,manage_stock:true,low_stock_amount:2,date_created:'2026-09-22T10:00:00',images:[{id:6,alt:'Blue linen'}],meta_data:[{key:'sizing',value:{sizes:['S','M']}}]};
    expect((await native.execute(config(),'PUT /products/{id}',{path:{id:42},body:product},owners)).status).toBe('acknowledged');expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual(product);expect(fetch.mock.calls[0][0]).toBe('https://shop.example.com/store/wp-json/wc/v3/products/42');
    const order={manual_update:true,created_via:'admin',billing:{email:'buyer@example.invalid'},shipping:{address_1:'Example Street'},line_items:[{id:449,quantity:2,meta_data:[{id:12,key:'size',value:'M'}]}]};
    const result=await native.execute(config(),'PUT /orders/{id}',{path:{id:723},body:order},owners);expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual(order);expect(result.data).toMatchObject({billing:{email:'buyer@example.invalid'},shipping:{address_1:'Example Street'},customer_note:'error is a merchant word'});
    expect(fetch.mock.calls[0][1].headers.authorization).toBe('Basic '+Buffer.from(config().credentials.consumer_key+':'+config().credentials.consumer_secret).toString('base64'));
  });
  it('uses current status arrays and bracketed WordPress filters without losing pagination metadata',async()=>{
    const fetch=vi.fn().mockResolvedValue(response([{id:723}],200,{'x-wp-total':'235','x-wp-totalpages':'3'}));vi.stubGlobal('fetch',fetch);
    const result=await native.execute(config(),'GET /orders',{query:{status:['processing','on-hold'],created_via:['checkout','admin'],include:[723,724],per_page:100,page:2}},owners),url=new URL(fetch.mock.calls[0][0]);
    expect(url.searchParams.get('status[0]')).toBe('processing');expect(url.searchParams.get('status[1]')).toBe('on-hold');expect(url.searchParams.get('include[1]')).toBe('724');expect(result).toEqual({data:[{id:723}],pagination:{total:235,total_pages:3}});expect(fetch).toHaveBeenCalledTimes(1);
  });
  it.each(['GET /orders', 'GET /products'])('recovers a large first page and continues once at the effective size for %s',async action=>{
    const rows = [101, 102, 103, 104, 105].map(id => ({id}));
    const fetch = vi.fn(async (raw: string) => {
      const query = new URL(raw).searchParams;
      const size = Number(query.get('per_page'));
      const page = Number(query.get('page') || 1);
      if (size > 3) return new Response('x'.repeat(1024 * 1024 + 1));
      return response(rows.slice((page - 1) * size, page * size), 200,
        {'x-wp-total':'5', 'x-wp-totalpages':'2'});
    });
    vi.stubGlobal('fetch', fetch);
    const first = await native.execute(config(), action, {query:{include:rows.map(row=>row.id), per_page:12}}, owners);
    expect(first.pagination).toEqual({total:5, total_pages:2, per_page:3});
    const second = await native.execute(config(), action,
      {query:{include:rows.map(row=>row.id), per_page:first.pagination.per_page, page:2}}, owners);
    expect([...first.data, ...second.data]).toEqual(rows);
    expect(fetch.mock.calls.map(([url])=>new URL(url).searchParams.get('per_page'))).toEqual(['12','6','3','3']);
    for (const [url] of fetch.mock.calls) expect(new URL(url).searchParams.get('include[4]')).toBe('105');
  });

  it('preserves size failures and never replays writes, subsequent pages or rate limits',async()=>{
    const overLimit = () => new Response('x'.repeat(1024 * 1024 + 1));
    const fetch = vi.fn().mockImplementationOnce(overLimit).mockImplementationOnce(overLimit)
      .mockResolvedValueOnce(response({},429,{'retry-after':'10'}))
      .mockImplementationOnce(overLimit).mockImplementationOnce(overLimit).mockImplementationOnce(overLimit);
    vi.stubGlobal('fetch',fetch);
    await expect(native.execute(config(),'GET /orders',{query:{per_page:8,page:2}},owners))
      .rejects.toMatchObject({code:'E_CONNECTOR_RESPONSE_TOO_LARGE'});
    await expect(native.execute(config(),'POST /products',{body:{name:'Bounded item'}},owners))
      .rejects.toMatchObject({code:'E_CONNECTOR_RESPONSE_TOO_LARGE'});
    await expect(native.execute(config(),'GET /products',{query:{per_page:8}},owners))
      .rejects.toMatchObject({code:'E_TOOL_CALL_RATE_LIMIT'});
    expect(fetch).toHaveBeenCalledTimes(3);
    await expect(native.execute(config(),'GET /products',{query:{per_page:8}},owners))
      .rejects.toMatchObject({code:'E_CONNECTOR_RESPONSE_TOO_LARGE'});
    expect(fetch).toHaveBeenCalledTimes(6);
  });
  it('supports published related/suggested products and read-only refund previews without creating refunds',async()=>{
    const preview={breakdown:{products:{items:[{id:449,quantity:1,total:'11.00'}]}},subtotal:'10.00',tax:'1.00',total:'11.00',max_refundable:'22.00'};
    const fetch=vi.fn().mockResolvedValueOnce(response({related_ids:[42,43]})).mockResolvedValueOnce(response([])).mockResolvedValueOnce(response(preview));vi.stubGlobal('fetch',fetch);
    expect((await native.execute(config(),'GET /products/{id}/related',{path:{id:41}},owners)).data).toEqual({related_ids:[42,43]});
    await native.execute(config(),'GET /products/suggested-products',{query:{categories:[7],tags:[9],limit:5}},owners);expect(new URL(fetch.mock.calls[1][0]).searchParams.get('categories[0]')).toBe('7');
    const body={line_items:[{line_item_id:449,quantity:1,refund_total:11}]};expect(await native.execute(config(),'POST /orders/{order_id}/refunds/preview',{path:{order_id:723},body},owners)).toEqual({data:preview});expect(JSON.parse(fetch.mock.calls[2][1].body)).toEqual(body);
    await expect(native.execute(config(),'POST /orders/{order_id}/refunds/preview',{path:{order_id:723},body:{line_items:[{quantity:1}]}},owners)).rejects.toMatchObject({code:'E_BAD_INPUT'});expect(fetch).toHaveBeenCalledTimes(3);
    expect(native.actionsFor()['POST /products/{product_id}/variations/generate']).toBeUndefined();
  });
  it('accepts string shipping method identifiers from the official resource schema',async()=>{const fetch=vi.fn().mockResolvedValue(response({id:'flat_rate',title:'Flat rate'}));vi.stubGlobal('fetch',fetch);expect((await native.execute(config(),'GET /shipping_methods/{id}',{path:{id:'flat_rate'}},owners)).data.id).toBe('flat_rate');});
  it('retains tax postcode/city arrays and custom store tax classes omitted by the old example',async()=>{
    const fetch=vi.fn().mockResolvedValue(response({id:11,postcodes:['10001','10002'],cities:['New York']}));vi.stubGlobal('fetch',fetch);
    const body={country:'US',state:'NY',postcodes:['10001','10002'],cities:['New York'],rate:'8.8750',class:'merchant-special',priority:1};await native.execute(config(),'POST /taxes',{body},owners);expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual(body);
  });
  it('replaces shipping locations with a root array, permits explicit clearing and accepts instance setting maps',async()=>{
    const fetch=vi.fn().mockResolvedValueOnce(response([{code:'US:NY',type:'state'}])).mockResolvedValueOnce(response([])).mockResolvedValueOnce(response({instance_id:9,settings:{cost:{value:'5.00'}}}));vi.stubGlobal('fetch',fetch);
    await native.execute(config(),'PUT /shipping/zones/{id}/locations',{path:{id:5},body:[{code:'US:NY',type:'state'}]},owners);expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual([{code:'US:NY',type:'state'}]);
    expect(await native.execute(config(),'PUT /shipping/zones/{id}/locations',{path:{id:5},body:[]},owners)).toMatchObject({status:'acknowledged',data:[]});
    const body={enabled:true,settings:{cost:'5.00',tax_status:'taxable',dimensions:{width:320,height:240,crop:true}}};await native.execute(config(),'PUT /shipping/zones/{zone_id}/methods/{instance_id}',{path:{zone_id:5,instance_id:9},body},owners);expect(JSON.parse(fetch.mock.calls[2][1].body)).toEqual(body);
  });
  it('preserves successful batch items, classifies official per-item errors and rejects missing or unrelated acknowledgements',async()=>{
    const fetch=vi.fn().mockResolvedValueOnce(response({create:[{id:90,name:'New'}],update:[{id:12,error:{code:'invalid_tax',message:'private buyer@example.invalid',data:{status:400,private:'hidden'}}}],delete:[{id:13}]})).mockResolvedValueOnce(response({update:[]})).mockResolvedValueOnce(response({update:[{id:99}]}));vi.stubGlobal('fetch',fetch);
    const body={create:[{name:'New'}],update:[{id:12,name:'Old'}],delete:[13]};expect(await native.execute(config(),'POST /taxes/batch',{body},owners)).toEqual({status:'partial_or_failed',data:{create:[{id:90,name:'New'}],update:[{id:12,error:{code:'invalid_tax',data:{status:400}}}],delete:[{id:13}]}});
    for(let i=0;i<2;i++)await expect(native.execute(config(),'POST /taxes/batch',{body:{update:[{id:12,name:'Old'}]}},owners)).rejects.toMatchObject({code:'E_TOOL_CALL_UPSTREAM'});expect(fetch).toHaveBeenCalledTimes(3);
  });
  it('rejects false acknowledgements, preserves legitimate empty collections and strips credential echoes only',async()=>{
    const fetch=vi.fn().mockResolvedValueOnce(response({})).mockResolvedValueOnce(response({id:999})).mockResolvedValueOnce(response([])).mockResolvedValueOnce(response({code:'bad_input',message:'private response',data:{status:400}})).mockResolvedValueOnce(response({id:42,name:config().credentials.consumer_secret,meta_data:[{key:'error',value:'keep'}],consumer_key:'hidden'}));vi.stubGlobal('fetch',fetch);
    await expect(native.execute(config(),'PUT /products/{id}',{path:{id:42},body:{name:'New'}},owners)).rejects.toMatchObject({code:'E_TOOL_CALL_UPSTREAM'});await expect(native.execute(config(),'GET /products/{id}',{path:{id:42}},owners)).rejects.toMatchObject({code:'E_TOOL_CALL_UPSTREAM'});
    expect(await native.execute(config(),'GET /products',{},owners)).toEqual({data:[]});await expect(native.execute(config(),'GET /products',{},owners)).rejects.toThrow('WooCommerce returned a business error');expect((await native.execute(config(),'GET /products/{id}',{path:{id:42}},owners)).data).toEqual({id:42,name:'[redacted]',meta_data:[{key:'error',value:'keep'}]});
  });
  it('blocks malformed fields, size, duplicate/combined batch overflow and unsafe store before IO',async()=>{
    const fetch=vi.fn();vi.stubGlobal('fetch',fetch);
    for(const [name,p]of [['GET /products',{headers:{authorization:'other'}}],['GET /products',{query:{per_page:101}}],['PUT /products/{id}',{path:{id:42},body:{unpublished_field:true}}],['PUT /products/{id}',{path:{id:42},body:{name:'x'.repeat(256*1024)}}],['POST /taxes/batch',{body:{update:[{id:1},{id:1}]}}],['POST /taxes/batch',{body:{update:Array.from({length:6},(_,i)=>({id:i+1})),delete:[7,8,9,10,11]}}],['GET /taxes',{query:{page:0}}]])await expect(native.execute(config(),name,p,owners)).rejects.toMatchObject({code:'E_BAD_INPUT'});
    const c=config();c.metadata.store_url='https://127.0.0.1/private';await expect(native.execute(c,'GET /products',{},owners)).rejects.toThrow('invalid WooCommerce store binding');expect(fetch).not.toHaveBeenCalled();
  });
  it('classifies HTTP/body size/cancellation/timeout failures without retries or provider error text',async()=>{
    for(const [status,code]of [[403,'E_TOOL_CALL_AUTH'],[429,'E_TOOL_CALL_RATE_LIMIT'],[503,'E_TOOL_CALL_UPSTREAM']] as const){const fetch=vi.fn().mockResolvedValue(response({message:'private data'},status));vi.stubGlobal('fetch',fetch);await expect(native.execute(config(),'GET /products',{},owners)).rejects.toMatchObject({code});expect(fetch).toHaveBeenCalledTimes(1);}
    const timeout=vi.fn().mockRejectedValue(new DOMException('private','TimeoutError'));vi.stubGlobal('fetch',timeout);await expect(native.execute(config(),'PUT /products/{id}',{path:{id:42},body:{name:'New'}},owners)).rejects.toMatchObject({code:'E_TOOL_CALL_TIMEOUT'});expect(timeout).toHaveBeenCalledTimes(1);
    const oversized=vi.fn().mockResolvedValue(response([{id:1,name:'x'.repeat(1024*1024)}]));vi.stubGlobal('fetch',oversized);await expect(native.execute(config(),'GET /products',{},owners)).rejects.toMatchObject({code:'E_CONNECTOR_RESPONSE_TOO_LARGE'});expect(oversized).toHaveBeenCalledTimes(1);
    const controller=new AbortController();controller.abort();const fetch=vi.fn();vi.stubGlobal('fetch',fetch);await expect(withRequestSignal(controller.signal,()=>native.execute(config(),'GET /products',{},owners))).rejects.toMatchObject({code:'E_TOOL_CALL_CANCELLED'});expect(fetch).not.toHaveBeenCalled();
  });
});
