// อะไหล่ของรถ and its pick slips (ใบเบิก) are paused while they are redesigned (owner 2026-12-04: "ใช้งานยากเกินไป").
// Their menus and pages are hidden here; the server reports the flow off for every branch (backend utils/jobParts.js
// getPartsSettings), so the job page's parts box hides itself. The data is kept: set this to true (and the server's
// PARTS_FLOW_PAUSED=0) to bring them back.
export const PARTS_FLOW = false;
