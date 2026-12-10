'use strict';

// WooCommerce 11.3.1 REST v3: order fulfillments, setting options, payment
// gateways and system status tools. The adapter exposes a reviewed input and
// output surface for each route, including on stores with third-party plugins.
const id={type:'integer',minimum:1,maximum:Number.MAX_SAFE_INTEGER};
const string=(maxLength=200)=>({type:'string',minLength:1,maxLength});
const text=maxLength=>({type:'string',maxLength});
const boolean={type:'boolean'};
const object=(properties,required=Object.keys(properties))=>({type:'object',properties,required,additionalProperties:false});
const array=(items,maxItems=10)=>({type:'array',items,minItems:1,maxItems});
const enumString=(...values)=>({type:'string',enum:values});
const yesNo=enumString('yes','no');
const settings={
  general:{
    woocommerce_calc_taxes:yesNo,
    woocommerce_currency_pos:enumString('left','right','left_space','right_space'),
  },
  products:{
    woocommerce_weight_unit:enumString('kg','g','lbs','oz'),
    woocommerce_dimension_unit:enumString('m','cm','mm','in','yd'),
    woocommerce_enable_reviews:yesNo,
  },
  tax:{
    woocommerce_prices_include_tax:yesNo,
    woocommerce_tax_round_at_subtotal:yesNo,
  },
};
const maintenanceIds=['clear_transients','clear_expired_transients'];
const metadataFields={
  _items:array(object({item_id:id,qty:id})),
  _tracking_number:string(),
  _shipment_provider:string(),
  _tracking_url:{...string(2048),format:'uri',pattern:'^https?://'},
  _delivery_date:text(40),
  _date_fulfilled:string(40),
};
const metadataList=array({oneOf:Object.entries(metadataFields).map(([key,value])=>object({key:enumString(key),value}))});
const notify=object({notify_customer:boolean},[]);
const orders=object({order_id:id});
const fulfillment=object({order_id:id,fulfillment_id:id});
const fulfillmentBody={status:string(),is_fulfilled:boolean,meta_data:metadataList};
const group=enumString(...Object.keys(settings));
const settingId=enumString(...Object.values(settings).flatMap(options=>Object.keys(options)));
const settingPath=object({group_id:group,id:settingId});
const gatewayPath=object({id:string()});
const toolPath=object({id:enumString(...maintenanceIds)});
const methods=Object.create(null);
function add(method,path,risk,kind,description,parts={},required=Object.keys(parts)){
  methods[method+' '+path]={method,path,risk,kind,description,input_schema:object(parts,required)};
}
const collection='/orders/{order_id}/fulfillments';
const item=collection+'/{fulfillment_id}';
const meta=item+'/metadata';
add('GET',collection,'R','fulfillment_list','List fulfillments for the selected order.',{path:orders});
add('POST',collection,'H','fulfillment','Create a fulfillment. Include _items and use notify_customer only to send the fulfillment email.',{
  path:orders,query:notify,body:object(fulfillmentBody,['meta_data']),
},['path','body']);
add('GET',collection+'/lookup','R','tracking','Look up the carrier and tracking link for a tracking number.',{
  path:orders,query:object({tracking_number:{...string(50),pattern:'[A-Za-z0-9]'}}),
});
add('GET',item,'R','fulfillment','Read one fulfillment belonging to the order.',{path:fulfillment});
add('PUT',item,'H','fulfillment','Update a fulfillment. Retain current metadata keys, including the order items.',{
  path:fulfillment,query:notify,body:object({...fulfillmentBody,customer_note:text(2000)},['meta_data']),
},['path','body']);
add('DELETE',item,'D','fulfillment_deleted','Delete a fulfillment. Omit notify_customer to skip sending an email.',{path:fulfillment,query:notify},['path']);
add('GET',meta,'R','metadata','Read reviewed fulfillment metadata such as order items and tracking.',{path:fulfillment});
add('PUT',meta,'H','metadata','Replace reviewed fulfillment metadata. Include the existing keys and the items.',{path:fulfillment,body:object({meta_data:metadataList})});
add('DELETE',meta,'D','metadata','Delete one reviewed tracking metadata key without changing the fulfillment items.',{
  path:fulfillment,body:object({meta_key:enumString(...Object.keys(metadataFields).filter(key=>key!=='_items'))}),
});
add('GET','/settings','R','setting_groups','List reviewed WooCommerce settings groups.');
add('GET','/settings/{group_id}','R','setting_list','Read reviewed non-secret options in a store settings group.',{path:object({group_id:group})});
add('GET','/settings/{group_id}/{id}','R','setting','Read a reviewed non-secret setting option.',{path:settingPath});
add('PUT','/settings/{group_id}/{id}','H','setting','Update a reviewed store setting option.',{path:settingPath,body:object({value:string()})});
add('POST','/settings/{group_id}/batch','H','setting_batch','Update up to ten reviewed options in one group. Some items can fail independently.',{
  path:object({group_id:group}),body:object({update:array(object({id:settingId,value:string()}))}),
});
const gatewayWrite={enabled:boolean,title:text(200),description:text(1000),order:{type:'integer',minimum:0,maximum:999}};
add('GET','/payment_gateways','R','gateway_list','List checkout gateways and their public details.');
add('GET','/payment_gateways/{id}','R','gateway','Read a checkout gateway without returning private settings.',{path:gatewayPath});
add('PUT','/payment_gateways/{id}','H','gateway','Change checkout availability, display text or order for a gateway.',{
  path:gatewayPath,body:{...object(gatewayWrite,[]),minProperties:1},
});
add('GET','/system_status/tools','R','maintenance_list','List the reviewed cache-maintenance tools available on this store.');
add('GET','/system_status/tools/{id}','R','maintenance','Describe a reviewed cache-maintenance tool.',{path:toolPath});
add('PUT','/system_status/tools/{id}','H','maintenance','Run a reviewed cache-maintenance tool.',{
  path:toolPath,body:object({confirm:{const:true}}),
});

const enabled=config=>typeof config?.metadata?.store_url==='string'
  && config.credentials?.merchant_management_store===config.metadata.store_url;
const isManagementAction=name=>Object.hasOwn(methods,name);
function requiresConfirmation(name,parameters){
  return isManagementAction(name)&&methods[name].risk!=='R'
    || ['POST /orders/{order_id}/refunds','refunds.create'].includes(name)
      &&parameters?.body?.compute_totals===true;
}
const isObject=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
function allowsTaskConfirmation(name,parameters){
  const row=methods[name];
  if(row?.method!=='PUT'||!['gateway','setting'].includes(row.kind))return false;
  if(!isObject(parameters?.path)||!isObject(parameters?.body)||!Object.keys(parameters.body).length)return false;
  return [...row.path.matchAll(/\{([^}]+)\}/g)].every(([,key])=>typeof parameters.path[key]==='string'&&parameters.path[key].trim());
}
const badInput=message=>{throw Object.assign(new Error(message),{code:'E_BAD_INPUT'});};
const badResponse=message=>{throw Object.assign(new Error(message),{code:'E_TOOL_CALL_UPSTREAM'});};
const select=(value,keys)=>Object.fromEntries(keys
  .filter(key=>['string','number','boolean'].includes(typeof value?.[key]))
  .map(key=>[key,value[key]]));
function unique(values,message){
  if(new Set(values).size!==values.length)badInput(message);
}
function validate(row,p){
  const {path,body}=p;
  if(row.kind==='setting' || row.kind==='setting_batch'){
    const options=settings[path.group_id];
    const updates=row.kind==='setting_batch'?body.update:[{id:path.id,...body}];
    unique(updates.map(update=>update.id),'Duplicate WooCommerce setting options');
    for(const {id,value} of updates){
      if(!Object.hasOwn(options,id)||(value!==undefined&&!options[id].enum.includes(value))){
        badInput('Choose a reviewed setting and a supported value for this group');
      }
    }
  }
  if(!body?.meta_data)return;
  unique(body.meta_data.map(entry=>entry.key),'Duplicate WooCommerce fulfillment metadata keys');
  const items=body.meta_data.find(entry=>entry.key==='_items')?.value;
  if(!items)badInput('Include the fulfillment order items when submitting metadata');
  unique(items.map(item=>item.item_id),'Duplicate WooCommerce fulfillment order items');
}
function verifyReplacement(before,p){
  if(!Array.isArray(before)||!before.some(entry=>entry?.key==='_items')
    || before.some(entry=>!p.body.meta_data.some(next=>next.key===entry?.key))){
    badInput('Read the current fulfillment metadata and keep all existing keys before replacing it');
  }
}
function metadata(value){
  if(!Array.isArray(value))badResponse('WooCommerce omitted fulfillment metadata');
  return value.filter(entry=>isObject(entry)&&Object.hasOwn(metadataFields,entry.key)).map(entry=>{
    if(entry.key==='_items'){
      if(!Array.isArray(entry.value))badResponse('WooCommerce omitted fulfillment order items');
      return {...select(entry,['id','key']),value:entry.value.map(item=>select(item,['item_id','qty']))};
    }
    if(typeof entry.value!=='string')badResponse('WooCommerce returned invalid tracking metadata');
    return select(entry,['id','key','value']);
  });
}
function matchesMetadata(key,expected,actual){
  if(key==='_items'){
    return Array.isArray(actual)&&actual.length===expected.length&&expected.every(item=>
      actual.some(returned=>String(returned.item_id)===String(item.item_id)&&String(returned.qty)===String(item.qty)));
  }
  if(key==='_date_fulfilled'&&typeof actual==='string'&&actual!==expected){
    // Core renders stored UTC datetimes in ISO 8601 form.
    const utcSql=/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
    const zoned=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
    const input=utcSql.test(expected)?expected.replace(' ','T')+'Z':expected;
    return zoned.test(input)&&zoned.test(actual)&&Date.parse(input)===Date.parse(actual);
  }
  return actual===expected;
}
function verifyMetadataWrite(requested,returned){
  for(const {key,value} of requested){
    const matches=returned.filter(entry=>entry.key===key);
    if(matches.length!==1||!matchesMetadata(key,value,matches[0].value)){
      badResponse('WooCommerce did not confirm the submitted fulfillment metadata. Inspect the fulfillment before retrying.');
    }
  }
}
function projectedFulfillment(value,path){
  if(value?.entity_type!=='WC_Order'||String(value.entity_id)!==String(path.order_id)
    ||!Number.isSafeInteger(value.id)||value.id<=0
    ||(path.fulfillment_id!==undefined&&value.id!==path.fulfillment_id)){
    badResponse('WooCommerce returned a fulfillment for a different resource');
  }
  return {...select(value,['id','entity_id','entity_type','status','is_fulfilled','date_updated','date_deleted']),meta_data:metadata(value.meta_data)};
}
function setting(value,groupId,expected){
  if(value?.id!==expected||!Object.hasOwn(settings[groupId],expected)
    ||(value.group_id!==undefined&&value.group_id!==groupId)||!settings[groupId][expected].enum.includes(value.value)
    ||value.type==='password'){
    badResponse('WooCommerce did not return the reviewed store setting');
  }
  return select(value,['id','group_id','type','value']);
}
function gateway(value,expected){
  if(typeof value?.id!=='string'||(expected&&value.id!==expected)||typeof value.enabled!=='boolean'){
    badResponse('WooCommerce did not return the requested payment gateway');
  }
  return select(value,['id','title','description','order','enabled','method_title','method_description']);
}
function maintenance(value,expected){
  if(value?.id!==expected||!maintenanceIds.includes(expected))badResponse('WooCommerce did not return the reviewed maintenance tool');
  return select(value,['id','name','description','action','success','message']);
}
function collectionResult(value,project){
  if(!Array.isArray(value))badResponse('WooCommerce omitted the requested collection');
  return value.flatMap(item=>{const result=project(item);return result===undefined?[]:[result];});
}
function project(row,p,data){
  const {path,body}=p;
  switch(row.kind){
    case 'fulfillment_list':
      return {data:collectionResult(data,value=>projectedFulfillment(value,path))};
    case 'fulfillment': {
      const value=projectedFulfillment(data,path);
      if(body&&Object.hasOwn(body,'is_fulfilled')&&value.is_fulfilled!==body.is_fulfilled)badResponse('WooCommerce did not acknowledge the fulfillment state');
      if(body?.status!==undefined&&value.status!==body.status)badResponse('WooCommerce did not confirm the requested fulfillment status. Inspect the fulfillment before retrying.');
      if(body?.meta_data)verifyMetadataWrite(body.meta_data,value.meta_data);
      return {data:value};
    }
    case 'tracking': {
      const raw=p.query.tracking_number;
      const normalized=raw.toUpperCase().replace(/[^A-Z0-9]/g,'');
      // Core returns an empty array when no carrier recognizes the number.
      if(Array.isArray(data)&&data.length===0){
        return {data:{tracking_number:normalized,shipping_provider:'',tracking_url:''}};
      }
      if(!isObject(data)||![raw,normalized].includes(data.tracking_number)){
        badResponse('WooCommerce omitted the requested tracking result');
      }
      const possible=data.possibilities;
      return {data:{
        ...select(data,['tracking_number','shipping_provider','tracking_url']),
        ...(Array.isArray(possible)?{possibilities:possible.filter(value=>typeof value==='string').slice(0,100)}:{}),
        ...(isObject(possible)?{possibilities:Object.fromEntries(Object.entries(possible).slice(0,100)
          .map(([carrier,value])=>[carrier,select(value,['url','ambiguity_score'])]))}:{}),
      }};
    }
    case 'fulfillment_deleted':
      if(typeof data?.message!=='string'||!data.message)badResponse('WooCommerce omitted the fulfillment deletion acknowledgement');
      return {data:{message:data.message}};
    case 'metadata': {
      const result=metadata(data);
      if(body?.meta_key&&result.some(entry=>entry.key===body.meta_key))badResponse('WooCommerce did not acknowledge removal of the metadata key');
      if(body?.meta_data)verifyMetadataWrite(body.meta_data,result);
      return {data:result};
    }
    case 'setting_groups':
      return {data:collectionResult(data,value=>Object.hasOwn(settings,value?.id)?select(value,['id','label','description','parent_id']):undefined)};
    case 'setting_list':
      return {data:collectionResult(data,value=>Object.hasOwn(settings[path.group_id],value?.id)&&value.type!=='password'
        ?setting(value,path.group_id,value.id):undefined)};
    case 'setting': {
      const value=setting(data,path.group_id,path.id);
      if(body&&value.value!==body.value)badResponse('WooCommerce did not acknowledge the requested setting value');
      return {data:value};
    }
    case 'setting_batch': {
      if(!Array.isArray(data?.update)||data.update.length!==body.update.length)badResponse('WooCommerce omitted batch setting acknowledgements');
      let partial=false;
      const update=data.update.map((value,i)=>{
        const requested=body.update[i];
        if(value?.id!==requested.id)badResponse('WooCommerce returned an unrelated batch setting');
        if(typeof value.error?.code==='string'){
          partial=true;
          const status=value.error.data?.status;
          return {id:value.id,error:{code:'invalid',...(Number.isInteger(status)?{data:{status}}:{})}};
        }
        const actual=setting(value,path.group_id,requested.id);
        if(actual.value!==requested.value)badResponse('WooCommerce did not acknowledge the requested batch setting value');
        return actual;
      });
      return {data:{update},partial};
    }
    case 'gateway_list':
      return {data:collectionResult(data,value=>gateway(value))};
    case 'gateway': {
      const value=gateway(data,path.id);
      for(const [key,requested] of Object.entries(body??{})){
        // WooCommerce also returns the sort order as a decimal string.
        if(value[key]!==requested&&!(key==='order'&&value.order===String(requested))){
          badResponse('WooCommerce did not confirm the requested gateway setting. Inspect the gateway before retrying.');
        }
      }
      return {data:value};
    }
    case 'maintenance_list':
      return {data:collectionResult(data,value=>maintenanceIds.includes(value?.id)?maintenance(value,value.id):undefined)};
    case 'maintenance': {
      const value=maintenance(data,path.id);
      if(body&&value.success!==true)badResponse('WooCommerce did not complete the maintenance action');
      return {data:value};
    }
    default:
      badResponse('WooCommerce response type is unavailable');
  }
}
module.exports={methods,enabled,isManagementAction,requiresConfirmation,allowsTaskConfirmation,validate,verifyReplacement,project};
