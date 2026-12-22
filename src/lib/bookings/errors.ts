export type BookingServiceErrorCode =
	| 'VALIDATION_ERROR'
	| 'NOT_FOUND'
	| 'FORBIDDEN'
	| 'INVALID_STATE'
	| 'REFUND_REQUIRED'
	| 'PAYMENT_ERROR'
	| 'INTERNAL_ERROR'

const STATUS_BY_CODE: Record<BookingServiceErrorCode, number> = {
	VALIDATION_ERROR: 400,
	NOT_FOUND: 404,
	FORBIDDEN: 403,
	INVALID_STATE: 400,
	REFUND_REQUIRED: 409,
	PAYMENT_ERROR: 502,
	INTERNAL_ERROR: 500
}

export class BookingServiceError extends Error {
	readonly code: BookingServiceErrorCode
	readonly statusCode: number
	readonly details?: string

	constructor(
		code: BookingServiceErrorCode,
		message: string,
		options?: { statusCode?: number; details?: string; cause?: unknown }
	) {
		super(message)
		this.name = 'BookingServiceError'
		this.code = code
		this.statusCode = options?.statusCode ?? STATUS_BY_CODE[code]
		this.details = options?.details
		if (options?.cause !== undefined) {
			;(this as { cause?: unknown }).cause = options.cause
		}
	}
}

export function isBookingServiceError(error: unknown): error is BookingServiceError {
	return error instanceof BookingServiceError
}
