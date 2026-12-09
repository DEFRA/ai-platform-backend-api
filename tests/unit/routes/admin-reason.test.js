describe('the reason fail action', () => {
  test(
    'names the configured reason ' + 'limit in both reason messages',
    async () => {
      vi.resetModules()
      vi.stubEnv('LIMITS_REASON_MAX', '100')

      const { reasonPayload, reasonFailAction } =
        await import('../../../src/routes/admin-reason.js')

      vi.unstubAllEnvs()

      const refusal = (payload) => {
        const { error } = reasonPayload.validate(payload)

        return Promise.resolve()
          .then(() => reasonFailAction({}, {}, error))
          .catch((boom) => boom.output.payload.message)
      }

      expect(await refusal({ reason: 'x'.repeat(101) })).toBe(
        'The reason must be 100 characters or fewer'
      )
      expect(await refusal({})).toBe(
        'A reason is required, up to 100 characters'
      )
    }
  )
})
