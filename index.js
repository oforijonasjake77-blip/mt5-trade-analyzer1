import express from 'express';
import cors from 'cors';
import 'dotenv/config';

const app = express();
app.use(cors());
app.use(express.json({ limit: '8mb' }));

const PORT = Number(process.env.PORT || 8080);
const TWELVE_DATA_KEY = process.env.TWELVE_DATA_API_KEY;
const FINNHUB_KEY = process.env.FINNHUB_API_KEY;
const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
const ALLOWED_MIME = new Set(['image/jpeg', 'image/png', 'image/webp']);
const intervals = { M5:'5min', M15:'15min', M30:'30min', H1:'1h', H4:'4h', D1:'1day' };
const symbolMap = {
  EURUSD:'EUR/USD', GBPUSD:'GBP/USD', USDJPY:'USD/JPY',
  XAUUSD:'XAU/USD', BTCUSD:'BTC/USD'
};

app.use((req,res,next) => {
  res.setHeader('X-Content-Type-Options','nosniff');
  next();
});
app.get('/health', (_req,res) => res.json({
  ok:true, service:'MT5 Trade Analyzer API',
  providers:{ marketData:Boolean(TWELVE_DATA_KEY), news:Boolean(FINNHUB_KEY), vision:Boolean(OPENAI_API_KEY) }
}));

function mean(a){ return a.reduce((s,x)=>s+x,0)/a.length; }
function ema(values, period){
  const k=2/(period+1); let e=mean(values.slice(0,period)); const out=Array(period-1).fill(null);
  out.push(e); for(let i=period;i<values.length;i++){e=values[i]*k+e*(1-k);out.push(e);} return out;
}
function rsi(values, period=14){
  if(values.length<=period) return null;
  let gains=0,losses=0;
  for(let i=1;i<=period;i++){const d=values[i]-values[i-1]; if(d>0)gains+=d;else losses-=d;}
  let ag=gains/period, al=losses/period;
  for(let i=period+1;i<values.length;i++){const d=values[i]-values[i-1];ag=(ag*(period-1)+Math.max(d,0))/period;al=(al*(period-1)+Math.max(-d,0))/period;}
  if(al===0&&ag===0)return 50; if(al===0)return 100; return 100-(100/(1+ag/al));
}
function atr(candles, period=14){
  const trs=[];
  for(let i=1;i<candles.length;i++){
    const c=candles[i], p=candles[i-1];
    trs.push(Math.max(c.high-c.low,Math.abs(c.high-p.close),Math.abs(c.low-p.close)));
  }
  return trs.length>=period?mean(trs.slice(-period)):null;
}
function roundPrice(n, symbol){
  const digits=symbol.includes('JPY')?3:(symbol==='XAUUSD'||symbol==='BTCUSD'?2:5);
  return Number(n.toFixed(digits));
}
function analyzeCandles(candles, symbol, timeframe){
  const closes=candles.map(c=>c.close), latest=candles[candles.length-1];
  const e20=ema(closes,20).at(-1), e50=ema(closes,50).at(-1), r=rsi(closes), a=atr(candles);
  if(!e20||!e50||r===null||!a||!Number.isFinite(a)) return {signal:'WAIT',summary:'Not enough valid candle data to calculate indicators.',confidence:0};
  const trendUp=latest.close>e20&&e20>e50, trendDown=latest.close<e20&&e20<e50;
  const momentumUp=r>=50&&r<=68, momentumDown=r<=50&&r>=32;
  const recent=candles.slice(-20);
  const support=Math.min(...recent.map(c=>c.low)), resistance=Math.max(...recent.map(c=>c.high));
  let signal='WAIT', score=0, reasons=[];
  if(trendUp){score++;reasons.push('price and EMA structure indicate an upward trend');}
  if(trendDown){score++;reasons.push('price and EMA structure indicate a downward trend');}
  if(trendUp&&momentumUp){score++;reasons.push(`RSI ${r.toFixed(1)} supports bullish momentum without being extremely overbought`);signal='BUY';}
  if(trendDown&&momentumDown){score++;reasons.push(`RSI ${r.toFixed(1)} supports bearish momentum without being extremely oversold`);signal='SELL';}
  if((signal==='BUY'&&r>70)||(signal==='SELL'&&r<30)){signal='WAIT';reasons.push('momentum is stretched; avoid chasing');}
  if(signal==='WAIT') reasons.push('trend and momentum do not provide sufficient confluence');
  const entry=latest.close, stopDistance=1.5*a, targetDistance=2.25*a;
  const stopLoss=signal==='BUY'?entry-stopDistance:signal==='SELL'?entry+stopDistance:null;
  const takeProfit=signal==='BUY'?entry+targetDistance:signal==='SELL'?entry-targetDistance:null;
  const expiryMinutes={M5:15,M15:45,M30:90,H1:180,H4:720,D1:1440}[timeframe]||60;
  return {
    signal, summary:`${reasons.join('; ')}. This is a rule-based setup, not a guaranteed forecast.`,
    entry:signal==='WAIT'?null:roundPrice(entry,symbol),
    stopLoss:stopLoss===null?null:roundPrice(stopLoss,symbol),
    takeProfit:takeProfit===null?null:roundPrice(takeProfit,symbol),
    validUntil:new Date(Date.now()+expiryMinutes*60000).toISOString(),
    confidence:signal==='WAIT'?0:Math.min(85,50+score*10),
    confidenceMeaning:'Confluence score (not a calibrated probability of winning)',
    indicators:{ema20:roundPrice(e20,symbol),ema50:roundPrice(e50,symbol),rsi:Number(r.toFixed(1)),atr:roundPrice(a,symbol),support:roundPrice(support,symbol),resistance:roundPrice(resistance,symbol)},
    candleTime:latest.datetime
  };
}
async function getCandles(symbol,timeframe){
  if(!TWELVE_DATA_KEY) throw new Error('Set TWELVE_DATA_API_KEY in server environment.');
  const providerSymbol=symbolMap[symbol]||symbol;
  const url=new URL('https://api.twelvedata.com/time_series');
  url.search=new URLSearchParams({symbol:providerSymbol,interval:intervals[timeframe],outputsize:'120',timezone:'UTC',apikey:TWELVE_DATA_KEY}).toString();
  const response=await fetch(url);
  if(!response.ok) throw new Error(`Market data provider HTTP ${response.status}`);
  const data=await response.json();
  if(data.status==='error'||!data.values) throw new Error(data.message||'Market data unavailable for this symbol/timeframe.');
  return data.values.reverse().map(x=>({datetime:x.datetime,open:Number(x.open),high:Number(x.high),low:Number(x.low),close:Number(x.close)})).filter(c=>Object.values(c).every(v=>typeof v==='number'?Number.isFinite(v):Boolean(v)));
}
async function getNews(){
  if(!FINNHUB_KEY)return {items:[],note:'News provider not configured'};
  try{
    const u=new URL('https://finnhub.io/api/v1/news');
    u.search=new URLSearchParams({category:'forex',token:FINNHUB_KEY});
    const r=await fetch(u); if(!r.ok)return {items:[],note:'News provider temporarily unavailable'};
    const data=await r.json();
    return {items:data.slice(0,8).map(n=>({headline:n.headline,source:n.source,url:n.url,datetime:new Date(n.datetime*1000).toISOString()}))};
  }catch{return {items:[],note:'Could not retrieve news'};}
}
async function inspectImage(imageBase64,mimeType,symbol,timeframe,notes){
  if(!OPENAI_API_KEY)return {available:false,summary:'Visual chart interpretation is not configured. The signal uses live candles and indicators only.'};
  const dataUrl=`data:${mimeType};base64,${imageBase64}`;
  const prompt=`Review this MetaTrader 5 chart screenshot for ${symbol} on ${timeframe}. Extract only visible facts: chart timeframe, visible price levels, obvious trend/structure, support/resistance and whether the screenshot appears stale or unclear. Do not make a trade recommendation, invent prices, or claim certainty. User notes: ${notes||'none'}. Return concise plain text.`;
  try{
    const r=await fetch('https://api.openai.com/v1/responses',{method:'POST',headers:{Authorization:`Bearer ${OPENAI_API_KEY}`,'Content-Type':'application/json'},body:JSON.stringify({model:process.env.OPENAI_VISION_MODEL||'gpt-4.1-mini',input:[{role:'user',content:[{type:'input_text',text:prompt},{type:'input_image',image_url:dataUrl}]}],max_output_tokens:350})});
    const d=await r.json(); if(!r.ok) throw new Error(d.error?.message||'Vision API error');
    const text=(d.output||[]).flatMap(o=>o.content||[]).filter(c=>c.type==='output_text').map(c=>c.text).join('\n');
    return {available:true,summary:text||'No visual details could be extracted.'};
  }catch(e){return {available:false,summary:`Image interpretation unavailable: ${e.message}`};}
}

app.post('/analyze',async(req,res)=>{
  const {symbol,timeframe,imageBase64,mimeType='image/jpeg',notes=''}=req.body||{};
  if(!symbol||!timeframe||!imageBase64)return res.status(400).json({error:'symbol, timeframe and chart image are required'});
  if(!intervals[timeframe])return res.status(400).json({error:'Unsupported timeframe'});
  if(!ALLOWED_MIME.has(mimeType))return res.status(415).json({error:'Use JPEG, PNG or WebP images'});
  if(typeof imageBase64!=='string'||imageBase64.length>7_500_000)return res.status(413).json({error:'Image is too large. Upload a smaller screenshot.'});
  if(!/^[A-Z0-9/._-]{3,20}$/i.test(symbol))return res.status(400).json({error:'Invalid symbol'});
  try{
    const [candles,news,imageReview]=await Promise.all([getCandles(symbol,timeframe),getNews(),inspectImage(imageBase64,mimeType,symbol,timeframe,String(notes).slice(0,500))]);
    const signal=analyzeCandles(candles,symbol,timeframe);
    const candleAge=Date.now()-new Date(candles.at(-1).datetime.replace(' ','T')+'Z').getTime();
    const maxAgeMs=({M5:12,M15:35,M30:65,H1:125,H4:500,D1:1800}[timeframe]||60)*60000;
    const stale=!Number.isFinite(candleAge)||candleAge>maxAgeMs;
    if(stale){signal.signal='WAIT';signal.entry=signal.stopLoss=signal.takeProfit=null;signal.confidence=0;signal.summary='Latest market candle appears stale. Wait for fresh data before considering a trade.';}
    signal.dataStatus=stale?'STALE':'FRESH';
    signal.marketTimestamp=candles.at(-1).datetime;
    signal.sources=[{name:'Twelve Data',type:'market data',url:'https://twelvedata.com/'},...(FINNHUB_KEY?[{name:'Finnhub',type:'news',url:'https://finnhub.io/'}]:[])];
    signal.news=news.items;
    signal.newsNote=news.note;
    signal.chartReview=imageReview;
    signal.disclaimer='For research and education only. Signals can lose money. Verify prices with your broker; no trades are placed automatically.';
    res.json(signal);
  }catch(e){res.status(503).json({error:e.message||'Analysis failed. No signal generated.'});}
});
app.listen(PORT,()=>console.log(`MT5 Trade Analyzer API listening on ${PORT}`));
