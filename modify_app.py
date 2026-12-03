import sys

with open('src/App.jsx', 'r', encoding='utf-8') as f:
    content = f.read()

# Replace adaptOrder and buildMultiWindowSchedule
old_sched = """function adaptOrder(tasks, mood, energy, chronotype, startMin) {
  const lowE  = energy==="low"  || mood<=2;
  const highE = energy==="high" && mood>=4;
  const ct    = CHRONOTYPES[chronotype];
  const inPeak = startMin >= ct.peakStart*60 && startMin < ct.peakEnd*60;
  return [...tasks].sort((a,b) => {
    const score = (t) => {
      let s = t.priority==="high" ? (inPeak?0:highE?10:20) : t.priority==="medium" ? 5 : 30;
      if (lowE && t.priority==="high")   s += 25;
      if (lowE && t.priority==="medium") s -= 5;
      return s;
    };
    return score(a) - score(b);
  });
}

function buildMultiWindowSchedule(tasks, windows, mood, energy, chronotype) {
  // windows: [{start, end}]  sorted by start
  const sortedWins = [...windows].sort((a,b) => toMin(a.start)-toMin(b.start));
  const ordered    = adaptOrder(tasks, mood, energy, chronotype, toMin(sortedWins[0]?.start||"09:00"));

  // Expand into chunks
  const chunks = [];
  ordered.forEach(t => {
    let rem = t.duration, part = 1;
    while (rem > 0) {
      const chunk = Math.min(rem, 60);
      chunks.push({ ...t, chunkDur: chunk, part: t.duration > 60 ? part : 0 });
      rem -= chunk; part++;
    }
  });

  const allBlocks = [];
  const warnings  = [];
  let   chunkIdx  = 0;

  sortedWins.forEach((win, wi) => {
    const winBlocks = [];
    let cursor = toMin(win.start);
    const endMin = toMin(win.end);

    if (endMin <= cursor) { warnings.push(`Window ${wi+1}: end must be after start.`); return; }

    // label divider
    winBlocks.push({ id:`win_${wi}`, type:"divider", label:`Window ${wi+1}  ·  ${win.start}–${win.end}`, totalMin: endMin-cursor });

    while (chunkIdx < chunks.length && cursor < endMin) {
      const c = chunks[chunkIdx];
      if (cursor + c.chunkDur > endMin) break; // doesn't fit in this window
      winBlocks.push({
        id: `${c.id}_p${c.part||0}_w${wi}`,
        taskId: c.id,
        name: c.part ? `${c.name} (pt.${c.part})` : c.name,
        priority: c.priority, duration: c.chunkDur,
        start: toTime(cursor), end: toTime(cursor + c.chunkDur),
        type: "task", windowIdx: wi,
      });
      cursor += c.chunkDur;
      chunkIdx++;
      const brk = c.chunkDur>=60?15:c.chunkDur>=30?10:5;
      if (cursor + brk <= endMin && chunkIdx < chunks.length) {
        winBlocks.push({ id:`brk_${cursor}_w${wi}`, type:"break", name:"Break", start:toTime(cursor), end:toTime(cursor+brk), duration:brk, windowIdx:wi });
        cursor += brk;
      }
    }
    allBlocks.push(...winBlocks);
  });

  while (chunkIdx < chunks.length) {
    warnings.push(`"${chunks[chunkIdx].name}" couldn't fit in any window.`);
    chunkIdx++;
  }

  return { blocks: allBlocks, warnings };
}"""

new_sched = """function adaptOrder(tasks, mood, energy, chronotype, startMin, analyticsPeakHour) {
  const lowE  = energy==="low"  || mood<=2;
  const highE = energy==="high" && mood>=4;
  
  let peakStart, peakEnd;
  if (analyticsPeakHour !== null && analyticsPeakHour !== undefined) {
    peakStart = analyticsPeakHour;
    peakEnd = analyticsPeakHour + 2;
  } else {
    const ct = CHRONOTYPES[chronotype];
    peakStart = ct.peakStart;
    peakEnd = ct.peakEnd;
  }
  
  const inPeak = startMin >= peakStart*60 && startMin < peakEnd*60;
  
  return [...tasks].sort((a,b) => {
    const score = (t) => {
      let s = t.priority==="high" ? (inPeak?0:highE?10:20) : t.priority==="medium" ? 5 : 30;
      if (lowE && t.priority==="high")   s += 25;
      if (lowE && t.priority==="medium") s -= 5;
      return s;
    };
    return score(a) - score(b);
  });
}

function buildMultiWindowSchedule(tasks, windows, mood, energy, chronotype, analyticsPeakHour) {
  const sortedWins = [...windows].sort((a,b) => toMin(a.start)-toMin(b.start));

  let remainingChunks = [];
  tasks.forEach(t => {
    let rem = t.duration, part = 1;
    while (rem > 0) {
      const chunk = Math.min(rem, 60);
      remainingChunks.push({ ...t, chunkDur: chunk, part: t.duration > 60 ? part : 0 });
      rem -= chunk; part++;
    }
  });

  const allBlocks = [];
  const warnings  = [];

  sortedWins.forEach((win, wi) => {
    let cursor = toMin(win.start);
    const endMin = toMin(win.end);

    if (endMin <= cursor) { warnings.push(`Window ${wi+1}: end must be after start.`); return; }

    allBlocks.push({ id:`win_${wi}`, type:"divider", label:`Window ${wi+1}  ·  ${win.start}–${win.end}`, totalMin: endMin-cursor });

    while (remainingChunks.length > 0 && cursor < endMin) {
      remainingChunks = adaptOrder(remainingChunks, mood, energy, chronotype, cursor, analyticsPeakHour);
      
      const cIdx = remainingChunks.findIndex(c => cursor + c.chunkDur <= endMin);
      if (cIdx === -1) break;
      
      const c = remainingChunks.splice(cIdx, 1)[0];
      
      allBlocks.push({
        id: `${c.id}_p${c.part||0}_w${wi}`,
        taskId: c.id,
        name: c.part ? `${c.name} (pt.${c.part})` : c.name,
        priority: c.priority, duration: c.chunkDur,
        start: toTime(cursor), end: toTime(cursor + c.chunkDur),
        type: "task", windowIdx: wi,
      });
      cursor += c.chunkDur;
      
      const brk = c.chunkDur>=60?15:c.chunkDur>=30?10:5;
      if (cursor + brk <= endMin && remainingChunks.length > 0) {
        allBlocks.push({ id:`brk_${cursor}_w${wi}`, type:"break", name:"Break", start:toTime(cursor), end:toTime(cursor+brk), duration:brk, windowIdx:wi });
        cursor += brk;
      }
    }
  });

  if (remainingChunks.length > 0) {
    const missed = [...new set(remainingChunks.map(c => c.name))];
    warnings.push(`Couldn't fit: ${missed.join(', ')}.`);
  }

  return { blocks: allBlocks, warnings };
}"""

content = content.replace(old_sched, new_sched)

# Replace callClaude
old_claude = """async function callClaude(prompt, maxTokens=900) {
  const r = await fetch("https://api.anthropic.com/v1/messages",{
    method:"POST",
    headers:{
      "Content-Type":"application/json",
      "anthropic-version":"2023-06-01",
      "anthropic-dangerous-direct-browser-access":"true",
    },
    body: JSON.stringify({ model:"claude-sonnet-4-20250514", max_tokens:maxTokens, messages:[{role:"user",content:prompt}] }),
  });
  if (!r.ok) {
    const err = await r.text();
    throw new Error(`API error ${r.status}: ${err}`);
  }
  const d = await r.json();
  const text = d.content?.map(i=>i.text||"").join("")||"{}";
  const clean = text.replace(/```json[\s\S]*?```|```[\s\S]*?```/g, s => s.replace(/```json|```/g,"")).trim();
  return JSON.parse(clean);
}"""

new_claude = """async function callClaude(prompt, maxTokens=900) {
  const apiKey = Store.getApiKey();
  if (!apiKey) throw new Error("Anthropic API key is not set. Please configure it in settings.");

  const r = await fetch("https://api.anthropic.com/v1/messages",{
    method:"POST",
    headers:{
      "Content-Type":"application/json",
      "x-api-key": apiKey,
      "anthropic-version":"2023-06-01",
      "anthropic-dangerous-direct-browser-access":"true",
    },
    body: JSON.stringify({ model:"claude-3-5-haiku-20241022", max_tokens:maxTokens, messages:[{role:"user",content:prompt}] }),
  });
  if (!r.ok) {
    const err = await r.text();
    throw new Error(`API error ${r.status}: ${err}`);
  }
  const d = await r.json();
  const text = d.content?.map(i=>i.text||"").join("")||"{}";
  try {
    const match = text.match(/\{[\s\S]*\}/);
    if (match) return JSON.parse(match[0]);
    return JSON.parse(text);
  } catch (e) {
    console.error("Failed to parse JSON from Claude:", text);
    throw e;
  }
}"""

content = content.replace(old_claude, new_claude)

# State variable for API Key
old_state = """  const [step, setStep]       = useState("onboard");
  const [profile, setProfile] = useState(Store.getProfile()||{chronotype:null,name:""});"""

new_state = """  const [step, setStep]       = useState("onboard");
  const [profile, setProfile] = useState(Store.getProfile()||{chronotype:null,name:""});
  const [apiKey, setApiKey]   = useState(Store.getApiKey());"""

content = content.replace(old_state, new_state)

# Generate call
old_generate = """    const {blocks,warnings:w} = buildMultiWindowSchedule(valid, windows, mood, energy, profile.chronotype);"""
new_generate = """    const {blocks,warnings:w} = buildMultiWindowSchedule(valid, windows, mood, energy, profile.chronotype, analytics.peakHour);"""

content = content.replace(old_generate, new_generate)

# Onboarding UI
old_onboard_btn = """              Store.saveProfile(profile); setErrors({}); setStep("mood");
            }} iconName="arrowR">Set up ZenTime</Btn>
          </div>
        )}"""

new_onboard_btn = """              if(!apiKey || !apiKey.trim()) errs.apiKey="Enter your Anthropic API Key";
              if(Object.keys(errs).length){setErrors(errs);return;}
              Store.saveProfile(profile); Store.saveApiKey(apiKey.trim()); setErrors({}); setStep("mood");
            }} iconName="arrowR">Set up ZenTime</Btn>
          </div>
        )}"""

# We need to insert the input before the button.
old_onboard_full = """              {errors.chronotype&&<div style={{color:"#f87171",fontSize:12,marginTop:6,fontFamily:F}}>{errors.chronotype}</div>}
            </Card>
            <Btn onClick={()=>{
              const errs={};
              if(!profile.chronotype) errs.chronotype="Pick your type";
              if(!profile.name.trim()) errs.name="Enter your name";
              if(Object.keys(errs).length){setErrors(errs);return;}
              Store.saveProfile(profile); setErrors({}); setStep("mood");
            }} iconName="arrowR">Set up ZenTime</Btn>"""

new_onboard_full = """              {errors.chronotype&&<div style={{color:"#f87171",fontSize:12,marginTop:6,fontFamily:F}}>{errors.chronotype}</div>}
            </Card>
            <Card>
              <SecTitle icon="brain">Anthropic API Key</SecTitle>
              <input type="password" placeholder="sk-ant-..." value={apiKey} onChange={e=>setApiKey(e.target.value)} style={css.input}/>
              <div style={{fontSize:11,color:"#5a5a80",marginTop:6,fontFamily:F}}>Required for AI coaching & duration suggestions. Stored locally.</div>
              {errors.apiKey&&<div style={{color:"#f87171",fontSize:12,marginTop:6,fontFamily:F}}>{errors.apiKey}</div>}
            </Card>
            <Btn onClick={()=>{
              const errs={};
              if(!profile.chronotype) errs.chronotype="Pick your type";
              if(!profile.name.trim()) errs.name="Enter your name";
              if(!apiKey || !apiKey.trim()) errs.apiKey="Enter your Anthropic API Key";
              if(Object.keys(errs).length){setErrors(errs);return;}
              Store.saveProfile(profile); Store.saveApiKey(apiKey.trim()); setErrors({}); setStep("mood");
            }} iconName="arrowR">Set up ZenTime</Btn>"""

content = content.replace(old_onboard_full, new_onboard_full)

with open('src/App.jsx', 'w', encoding='utf-8') as f:
    f.write(content)

print("Modification complete.")
