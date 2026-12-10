'use strict';

const {requestFetch,requestFailureCode,httpFailure}=require('./commerce-request-context.cjs');
const {readBody}=require('./storefront-admin-api.cjs');
const management=require('./woocommerce-merchant-management.cjs');
let contracts,actions,managementActions,validator;
const checks=new Map(),source=()=>contracts ||= require('./woocommerce-api-contracts.cjs');
const fail=(code,message)=>{throw Object.assign(new Error(message),{code});};
const isObject=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const actionSpecs=methods=>Object.fromEntries(Object.entries(methods).map(([name,row])=>
  [name,{risk:row.risk,description:row.description,input_schema:row.input_schema}]));
function actionsFor(config){
  actions ||= actionSpecs(source().methods);
  if(!management.enabled(config))return actions;
  return managementActions ||= {...actions,...actionSpecs(management.methods)};
}
const isNative=name=>Object.hasOwn(source().methods,name)||management.isManagementAction(name);
function rejectUnavailableAction(name){
  fail('E_BAD_INPUT',management.isManagementAction(name)
    ?'Enable merchant management in the WooCommerce connector menu for this store'
    :'Unknown WooCommerce merchant action; list the available actions before retrying');
}
const REFUND_CREATE='POST /orders/{order_id}/refunds';
const STORE_FIELDS=['mpn','customs_commodity_code','customs_country_of_origin','customs_description','cost_of_goods_sold'];
function validate(row,p){
  let text;try{text=JSON.stringify(p);}catch{fail('E_BAD_INPUT','Invalid WooCommerce action parameters');}
  if(!text||Buffer.byteLength(text)>256*1024)fail('E_BAD_INPUT','Invalid or oversized WooCommerce action parameters');
  if(!validator){const {AjvJsonSchemaValidator}=require('@modelcontextprotocol/sdk/validation/ajv');validator=new AjvJsonSchemaValidator();}
  let check=checks.get(row);if(!check){check=validator.getValidator(row.input_schema);checks.set(row,check);}
  if(!check(p).valid)fail('E_BAD_INPUT','Invalid WooCommerce action parameters; check the described fields and types');
  const limit=row.risk==='R'?100:row.risk==='W'?25:10;
  function bounded(value){if(Array.isArray(value)){if(value.length>limit)fail('E_BAD_INPUT','WooCommerce input exceeds the existing host batch limit');for(const item of value)bounded(item);}else if(isObject(value))for(const item of Object.values(value))bounded(item);}
  bounded(p);
  for(const value of Object.values(p.path||{}))if(typeof value==='string'&&(value==='.'||value==='..'||/[\/\\\u0000-\u001f\u007f]/.test(value)))fail('E_BAD_INPUT','Invalid WooCommerce resource identifier');
  if(row.method+' '+row.path===REFUND_CREATE){
    const {line_items:items=[],compute_totals:compute}=p.body;
    const ids=items.map(item=>Number(item.id));
    if(ids.some(id=>!Number.isSafeInteger(id))||new Set(ids).size!==ids.length)fail('E_BAD_INPUT','Invalid or duplicate WooCommerce refund line items');
    for(const item of items){
      const taxIds=(item.refund_tax||[]).map(tax=>Number(tax.id));
      if(taxIds.some(id=>!Number.isSafeInteger(id))||new Set(taxIds).size!==taxIds.length)fail('E_BAD_INPUT','Invalid or duplicate WooCommerce refund tax rates');
      if(!(compute&&item.quantity)&&item.refund_total===undefined&&!taxIds.length)fail('E_BAD_INPUT','Provide a refund quantity or an explicit amount for each WooCommerce line item');
    }
  }
  if(row.response_kind==='batch'){
    const total=Object.values(p.body).reduce((count,items)=>count+items.length,0);if(!total||total>limit)fail('E_BAD_INPUT','WooCommerce batch must contain 1 to 10 total operations');
    for(const key of ['update','delete']){const ids=(p.body[key]||[]).map(value=>key==='delete'?value:value.id);if(new Set(ids).size!==ids.length)fail('E_BAD_INPUT','Duplicate WooCommerce batch resource identifiers');}
  }
}
const PRIVATE_FIELDS=new Set(['consumerkey','consumersecret','accesstoken','refreshtoken','authorization','password','cookie']);
function output(value,secrets){
  if(typeof value==='string'){for(const secret of secrets)if(secret)value=value.split(secret).join('[redacted]');return value;}
  if(Array.isArray(value))return value.map(item=>output(item,secrets));
  if(!isObject(value))return value;
  return Object.fromEntries(Object.entries(value).filter(([key])=>!PRIVATE_FIELDS.has(key.replace(/[_-]/g,'').toLowerCase())).map(([key,item])=>[key,output(item,secrets)]));
}
// PHP/WordPress parses bracketed arrays and maps. Repeated plain keys would
// silently lose earlier filters; no caller can override the host or headers.
function addQuery(query,key,value){
  if(Array.isArray(value)){for(let i=0;i<value.length;i++)addQuery(query,key+'['+i+']',value[i]);}
  else if(isObject(value)){for(const [child,item]of Object.entries(value))addQuery(query,key+'['+child+']',item);}
  else query.append(key,value===null?'':String(value));
}
const wpError=value=>isObject(value)&&typeof value.code==='string'&&typeof value.message==='string'&&Number(value.data?.status)>=400;
async function readJson(response,deadline){
  let text;
  try{text=await readBody(response);}catch(error){
    if(error?.code==='E_CONNECTOR_RESPONSE_TOO_LARGE')fail(error.code,'WooCommerce response is too large');
    fail(requestFailureCode(error,deadline),'WooCommerce response could not be read');
  }
  try{return JSON.parse(text);}catch{fail('E_TOOL_CALL_UPSTREAM','WooCommerce returned invalid JSON');}
}
async function requireStoreFields(url,method,fields,headers,deadline){
  if(!fields.length)return;
  let response;
  try{
    response=await requestFetch(url,{method:'OPTIONS',headers,signal:deadline,redirect:'error'});
  }catch(error){
    fail(requestFailureCode(error,deadline),'WooCommerce capabilities could not be checked; no change was submitted');
  }
  if([404,405].includes(response.status))fail('E_BAD_INPUT','This WooCommerce store did not advertise the requested capability; no change was submitted');
  if(!response.ok)throw httpFailure(response.status,`WooCommerce capability check failed (HTTP ${response.status}); no change was submitted`);
  const document=await readJson(response,deadline);
  if(!Array.isArray(document?.endpoints)||!document.endpoints.some(endpoint=>
    Array.isArray(endpoint?.methods)&&endpoint.methods.includes(method)&&isObject(endpoint.args)
      &&fields.every(field=>Object.hasOwn(endpoint.args,field)&&isObject(endpoint.args[field])))){
    fail('E_BAD_INPUT','This WooCommerce store did not advertise the requested fields: '+fields.join(', '));
  }
}
function fieldsIn(items){
  return STORE_FIELDS.filter(field=>items.some(item=>Object.hasOwn(item,field)));
}
function numericAliasId(value){
  const id=typeof value==='string'&&/^[0-9]+$/.test(value)?Number(value):value;
  if(!Number.isSafeInteger(id)||id<1)fail('E_BAD_INPUT','WooCommerce requires a positive decimal resource identifier');
  return id;
}
function versionedAlias(name,p){
  if(name==='refunds.create'&&Object.hasOwn(p.body||{},'compute_totals')){
    if(typeof p.body.compute_totals!=='boolean')fail('E_BAD_INPUT','WooCommerce compute_totals must be true or false');
    if(p.body.compute_totals)return {name:REFUND_CREATE,p:{path:{order_id:numericAliasId(p.order_id)},body:p.body}};
  }
  if(!isObject(p.body)||!fieldsIn([p.body]).length
    ||!['products.create','products.update','variations.create','variations.update'].includes(name))return null;
  const method=name.endsWith('.update')?'PUT':'POST';
  const variation=name.startsWith('variations.');
  const path={
    ...(variation?{product_id:numericAliasId(p.product_id)}:{}),
    ...(method==='PUT'?{id:numericAliasId(p.id)}:{}),
  };
  const route=variation?'/products/{product_id}/variations':'/products';
  return {name:method+' '+route+(method==='PUT'? '/{id}':''),p:{...(Object.keys(path).length?{path}:{}),body:p.body}};
}
async function checkWriteCapabilities(base,route,row,p,headers,deadline){
  if(row.method+' '+row.path===REFUND_CREATE&&p.body.compute_totals){
    await requireStoreFields(base+route,'POST',['compute_totals'],headers,deadline);
  }
  if(!['products','products/{product_id}/variations'].includes(row.resource)||!p.body)return;
  if(row.response_kind==='batch'){
    const collection=base+route.slice(0,-'/batch'.length);
    const {create=[],update=[]}=p.body;
    await requireStoreFields(collection,'POST',fieldsIn(create),headers,deadline);
    if(update.length)await requireStoreFields(collection+'/'+update[0].id,'PUT',fieldsIn(update),headers,deadline);
  }else{
    await requireStoreFields(base+route,row.method,fieldsIn([p.body]),headers,deadline);
  }
}
function acknowledge(row,p,data){
  if(row.response_kind==='array'){
    if(!Array.isArray(data))fail('E_TOOL_CALL_UPSTREAM','WooCommerce omitted the resource collection');
    if(row.method==='PUT'&&row.path.endsWith('/locations')){
      if(data.length!==p.body.length||p.body.some(item=>!data.some(result=>result.code===item.code&&result.type===(item.type||'country'))))fail('E_TOOL_CALL_UPSTREAM','WooCommerce returned incomplete shipping locations');
    }return false;
  }
  if(row.response_kind==='string'){if(typeof data!=='string')fail('E_TOOL_CALL_UPSTREAM','WooCommerce returned an invalid resource value');return false;}
  if(!isObject(data))fail('E_TOOL_CALL_UPSTREAM','WooCommerce omitted the business acknowledgement');
  if(row.response_kind==='related'&&(!Array.isArray(data.related_ids)||data.related_ids.some(id=>!Number.isSafeInteger(id)||id<=0)))fail('E_TOOL_CALL_UPSTREAM','WooCommerce omitted related product identifiers');
  if(row.response_kind==='preview'&&(!isObject(data.breakdown)||['subtotal','tax','total','max_refundable'].some(key=>typeof data[key]!=='string')))fail('E_TOOL_CALL_UPSTREAM','WooCommerce omitted the refund preview');
  if(row.response_kind==='batch'){
    let partial=false;
    for(const group of ['create','update','delete']){
      const requested=p.body[group]||[],results=data[group]||[];
      if(!Array.isArray(results)||results.length!==requested.length)fail('E_TOOL_CALL_UPSTREAM','WooCommerce omitted batch acknowledgements');
      for(let i=0;i<results.length;i++){
        const item=results[i],expected=group==='create'?null:group==='delete'?requested[i]:requested[i].id;
        if(!isObject(item))fail('E_TOOL_CALL_UPSTREAM','WooCommerce returned an invalid batch acknowledgement');
        if(isObject(item.error)&&typeof item.error.code==='string'){
          partial=true;item.error={code:item.error.code,...(Number.isInteger(item.error.data?.status)?{data:{status:item.error.data.status}}:{})};
          if(expected!==null&&item.id!==undefined&&item.id!==expected)fail('E_TOOL_CALL_UPSTREAM','WooCommerce returned an unrelated batch failure');
        }else if(!Number.isSafeInteger(item.id)||item.id<=0||(expected!==null&&item.id!==expected))fail('E_TOOL_CALL_UPSTREAM','WooCommerce returned an unrelated batch resource');
      }
    }return partial;
  }
  if(row.ack_key){
    const value=data[row.ack_key];if(row.ack_key==='message'||row.ack_key==='slug'||row.resource==='shipping_methods'){if(typeof value!=='string'||!value.length)fail('E_TOOL_CALL_UPSTREAM','WooCommerce omitted the resource acknowledgement');}
    else if(!Number.isSafeInteger(value)||value<0)fail('E_TOOL_CALL_UPSTREAM','WooCommerce omitted the resource identifier');
    const expected=p.path?.[row.ack_key];if(expected!==undefined&&row.method!=='POST'&&value!==expected)fail('E_TOOL_CALL_UPSTREAM','WooCommerce returned an unrelated resource');
  }else if(!Object.keys(data).length)fail('E_TOOL_CALL_UPSTREAM','WooCommerce returned an empty resource acknowledgement');
  if(row.method+' '+row.path===REFUND_CREATE&&p.body.compute_totals){
    if(!data.id||typeof data.amount!=='string'||!/^\d+(?:\.\d+)?$/.test(data.amount)
      ||!Number.isFinite(Number(data.amount))||typeof data.refunded_payment!=='boolean'){
      fail('E_TOOL_CALL_UPSTREAM','WooCommerce omitted the computed refund amount or payment result; inspect the order before retrying');
    }
    return Number(data.amount)===0||p.body.api_refund!==false&&!data.refunded_payment;
  }
  return false;
}
async function execute(config,name,p={},owners){
  const isManagement=management.isManagementAction(name);
  if(isManagement&&!management.enabled(config))rejectUnavailableAction(name);
  const row=isManagement?management.methods[name]:Object.hasOwn(source().methods,name)?source().methods[name]:null;
  if(!row)fail('E_BAD_INPUT','Unknown WooCommerce merchant action');
  validate(row,p);
  if(isManagement)management.validate(row,p);
  const base=owners.base(config);let route=row.path;
  for(const [key,value]of Object.entries(p.path||{}))route=route.replace('{'+key+'}',encodeURIComponent(String(value)));
  if(/[{}]/.test(route))fail('E_BAD_INPUT','Missing WooCommerce resource identifier');
  const query=new URLSearchParams();for(const [key,value]of Object.entries(p.query||{}))addQuery(query,key,value);
  const authorization=Buffer.from(config.credentials.consumer_key+':'+config.credentials.consumer_secret).toString('base64');
  const deadline=AbortSignal.timeout(60000),headers={accept:'application/json',authorization:'Basic '+authorization},init={method:row.method,headers,signal:deadline,redirect:'error'};
  await checkWriteCapabilities(base,route,row,p,headers,deadline);
  if(isManagement&&row.method==='PUT'&&p.body?.meta_data){
    const metadataRoute=row.kind==='metadata'?route:route+'/metadata';
    const before=await requestJson(base+metadataRoute,{...init,method:'GET'},true);
    management.verifyReplacement(before.data,p);
  }
  if(p.body!==undefined){
    headers['content-type']='application/json';
    // The fulfillment controller reads JSON parameters directly, so its REST
    // schema default for status does not reach the datastore.
    const body=isManagement&&row.method==='POST'&&row.kind==='fulfillment'
      ?{status:p.body.is_fulfilled===true?'fulfilled':'unfulfilled',...p.body}:p.body;
    init.body=JSON.stringify(body);
  }
  const requestedPageSize=p.query?.per_page;
  const isFirstCollectionPage=(name==='GET /products'||name==='GET /orders')
    && (p.query?.page??1)===1 && (p.query?.offset??0)===0;
  let effectivePageSize=requestedPageSize;
  let resultPage;
  for(let attempt=1;attempt<=3;attempt++){
    try{
      resultPage=await requestJson(base+route+(query.size?'?'+query.toString():''),init,isManagement);
      break;
    }catch(error){
      if(!isFirstCollectionPage||error?.code!=='E_CONNECTOR_RESPONSE_TOO_LARGE'
        ||!Number.isInteger(effectivePageSize)||effectivePageSize<=1||attempt===3)throw error;
      effectivePageSize=Math.max(1,Math.floor(effectivePageSize/2));
      query.set('per_page',String(effectivePageSize));
    }
  }
  const {data,response}=resultPage;
  const result=isManagement?management.project(row,p,data):{data,partial:acknowledge(row,p,data)},pagination={};
  if(effectivePageSize!==requestedPageSize)pagination.per_page=effectivePageSize;
  for(const [header,key]of [['x-wp-total','total'],['x-wp-totalpages','total_pages']]){const value=response.headers.get(header);if(value!==null){if(!/^\d+$/.test(value)||!Number.isSafeInteger(Number(value)))fail('E_TOOL_CALL_UPSTREAM','WooCommerce returned invalid pagination');pagination[key]=Number(value);}}
  return {data:output(result.data,[config.credentials.consumer_key,config.credentials.consumer_secret,authorization]),...(Object.keys(pagination).length?{pagination}:{}),...(result.partial?{status:'partial_or_failed'}:row.risk!=='R'?{status:'acknowledged'}:{})};
}
async function requestJson(url,init,isManagement){
  const deadline=init.signal;
  let response;
  try{response=await requestFetch(url,init);}catch(error){fail(requestFailureCode(error,deadline),'WooCommerce request failed; inspect resource state before retrying an uncertain write');}
  if(isManagement&&response.status===404){
    const error=await readJson(response,deadline);
    if(error?.code==='rest_no_route')fail('E_BAD_INPUT','This WooCommerce store does not offer the requested merchant action');
    fail('E_BAD_INPUT','The WooCommerce resource is unavailable for this store');
  }
  if(!response.ok)throw httpFailure(response.status,`WooCommerce request failed (HTTP ${response.status})`);
  const data=await readJson(response,deadline);
  if(wpError(data))fail('E_TOOL_CALL_UPSTREAM','WooCommerce returned a business error');
  return {data,response};
}
module.exports={actionsFor,isNative,execute,rejectUnavailableAction,versionedAlias};
