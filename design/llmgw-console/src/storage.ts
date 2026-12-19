// Keep console preferences in this frame only. CDS previews have opaque origins.
for(const name of ['localStorage','sessionStorage']){
  const map=new Map<string,string>()
  const storage:Storage={
    get length(){return map.size},
    getItem:key=>map.get(key)??null,
    setItem:(key,value)=>{map.set(key,String(value))},
    key:index=>Array.from(map.keys())[index]??null,
    removeItem:key=>{map.delete(key)},
    clear:()=>map.clear()
  }
  Object.defineProperty(window,name,{value:storage,configurable:true})
}
