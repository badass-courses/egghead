import '@/styles/globals.css'
import '@/styles/login.css'

import type { ReactNode } from 'react'
import { Inter } from 'next/font/google'
import { Toaster } from 'react-hot-toast'
import { ThemeProvider } from '@/components/theme-provider'
import { TRPCReactProvider } from '@/trpc/react'

const inter = Inter({ subsets: ['latin'], variable: '--font-sans' })

export const metadata = {
	title: 'egghead Builder',
	icons: [{ rel: 'icon', url: '/favicon.ico' }],
}

export default function RootLayout({ children }: { children: ReactNode }) {
	return (
		<html lang="en" suppressHydrationWarning>
			<body className={`font-sans ${inter.variable}`}>
				<ThemeProvider
					attribute="class"
					defaultTheme="dark"
					enableSystem={false}
					disableTransitionOnChange
				>
					<TRPCReactProvider>
						<Toaster />
						<div className="flex min-h-screen flex-col">{children}</div>
					</TRPCReactProvider>
				</ThemeProvider>
			</body>
		</html>
	)
}
