type Form = { activeForm: 'lesson' | 'existing_lesson' }

type FormAction =
	| { type: 'open'; form: Form['activeForm'] }
	| { type: 'cancel' }
	| { type: 'added'; source: Form | null }

export function resourceFormReducer(state: Form | null, action: FormAction) {
	switch (action.type) {
		case 'open':
			// Each opening has its own identity, even when reopening the same form.
			return { activeForm: action.form }
		case 'cancel':
			return null
		case 'added':
			return state === action.source ? null : state
	}
}

export async function addResourceOnce(
	pending: Set<string>,
	id: string,
	add: () => Promise<unknown>,
) {
	if (pending.has(id)) return false
	pending.add(id)
	try {
		await add()
		return true
	} finally {
		pending.delete(id)
	}
}
