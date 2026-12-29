// Lack of a classification always means an explicit answer. These additional checks can
// only tighten a classification, never infer permission from the wording of an item.
export const protectedDecision = /[$€£¥₹]|\b(?:money|purchases?|buy|pay(?:ment|ing|s)?|paid|spend(?:ing)?|charges?|costs?|pricing|budget|bills?|billing|refunds?|renew\w*|subscriptions?|subscribe|usd|eur|gbp|euros?|dollars?|accounts?|credentials?|passwords?|permissions?|ownership|stores?|google play|app store|publish\w*|irreversible|permanent\w*|delet\w*|erase|wipe|destroy|cannot be undone|can['’]t be undone|uncertain|unclear)\b|πληρωμ|λογαριασμ|διαγραφ|χρέωσ|αγορά|δημοσίευ/i;

export function routineDecision(i: { approval?: string; title?: string; body?: string; options?: string | string[]; default_answer?: string | string[] }) {
	return i.approval === "routine" && ![i.title, i.body, i.options, i.default_answer].some((s) => s && protectedDecision.test(String(s)));
}
