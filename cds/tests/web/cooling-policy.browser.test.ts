import path from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';

it('分支快捷设置不允许用默认值覆盖未知配置，保存需回执相符', async () => {
  const bundle = await build({
    stdin:{resolveDir:path.resolve('web'), loader:'tsx',contents:`
      import { createRoot } from 'react-dom/client';
      import { CoolPolicyEditorModal } from './src/components/branch/CoolPolicyEditorModal';
      const root=createRoot(document.getElementById('root'));
      let num = 0;
      window.openRule=()=>root.render(<CoolPolicyEditorModal key={++num} onClose={()=>root.render(null)}/>);
    `},
    define:{ 'process.env.NODE_ENV':'"production"', 'import.meta.env':'{}' },
    alias: { '@': path.resolve('web/src') }, jsx:'automatic', loader:{'.css':'empty','.svg':'dataurl'},
    bundle:true,write:false,
  });
  const browser = await chromium.launch(process.env.CDS_CHROMIUM_PATH
    ? {executablePath:process.env.CDS_CHROMIUM_PATH} : {channel:'chrome'});
  try {
    const page=await browser.newPage({viewport:{width:390,height:870}, serviceWorkers:'block'});
    page.setDefaultTimeout(3000);
    const errors:string[]=[];
    const writes:unknown[]=[];
    const dynamic={enabled:false,config:{enabled:true,idleTTLSeconds:86400},capacityUsage:{current:32,max:null}};
    const fixed={enabled:true,config:{enabled:true,idleTTLSeconds:1200},capacityUsage:{current:5,max:10}};
    let reading:unknown;
    let receipt:unknown;
    page.on('pageerror',e=>errors.push(e.message));
    await page.route('**/*',route=>{
      const r=route.request(), url=new URL(r.url());
      if(url.origin !== 'https://cds.example.test')return route.abort();
      if(url.pathname==='/')return route.fulfill({contentType:'text/html',body:'<main id="root"></main>'});
      if(url.pathname.endsWith('/scheduler/state') && url.search==='?view=display' && r.method()==='GET')
        return route.fulfill({json:reading});
      if(url.pathname.endsWith('/scheduler/config') && r.method()==='PUT'){
        writes.push(r.postDataJSON());
        return route.fulfill({json:receipt});
      }
      return route.abort();
    });
    await page.goto('https://cds.example.test/');
    await page.addScriptTag({content:bundle.outputFiles[0].text});
    const open = async (value:unknown) => {
      reading=value;
      await page.evaluate(()=>(window as any).openRule());
    };
    const save = page.getByRole('button',{name:'保存并生效'});
    const minutes = page.getByLabel('常规空闲门槛');
    const enabled = page.getByRole('checkbox');
    for (const item of [{}, {config:null}, {config:{idleTTLSeconds:60}}, {enabled:false,config:{idleTTLSeconds:-1}}]) {
      await open(item);
      await page.getByRole('alert').filter({hasText:'未读到有效'}).waitFor();
      expect(await save.isDisabled()).toBe(true);
      expect(await minutes.count()).toBe(0);
    }
    expect(writes).toEqual([]);
    await open(dynamic);
    await page.getByText(/内存紧张时才考虑休眠/).waitFor();
    expect(await minutes.inputValue()).toBe('1440');
    expect(await enabled.isChecked()).toBe(false);
    await minutes.fill('60');
    receipt=dynamic;
    await save.click();
    await page.getByRole('alert').filter({hasText:'保存结果未确认'}).waitFor();
    expect(await save.isDisabled()).toBe(true);
    expect(writes).toEqual([{enabled:false,idleTTLSeconds:3600}]);
    await open(fixed);
    await page.getByText(/热池满时也可能提前休眠/).waitFor();
    expect(await minutes.inputValue()).toBe('20');
    expect(await enabled.isChecked()).toBe(true);
    receipt=fixed;
    await save.click();
    await page.getByRole('status').filter({hasText:'已保存'}).waitFor();
    expect(await save.isDisabled()).toBe(true);
    expect(writes).toHaveLength(2);
    const precise={...fixed, config:{enabled:true,idleTTLSeconds:61}};
    await open(precise);
    await page.getByText(/当前 61 秒/).waitFor();
    await enabled.uncheck();
    receipt={...precise,enabled:false,config:{enabled:false,idleTTLSeconds:61}};
    await save.click();
    await page.getByRole('status').filter({hasText:'已保存'}).waitFor();
    expect(writes[2]).toEqual({enabled:false,idleTTLSeconds:61});
    expect(errors).toEqual([]);
  } finally {await browser.close()}
}, 15_000);
