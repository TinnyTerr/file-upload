import { cva, type VariantProps } from "class-variance-authority";
import type * as React from "react";
import { cn } from "../../lib/cn";

const badgeVariants = cva(
	"inline-flex items-center gap-1 rounded-sm border px-2 py-0.5 text-xs font-medium transition-colors [&_svg]:size-3",
	{
		variants: {
			variant: {
				default: "border-border bg-primary text-primary-foreground",
				secondary: "border-border bg-secondary text-secondary-foreground",
				outline: "border-border text-foreground",
				success: "border-transparent bg-success/15 text-success",
				warning: "border-transparent bg-warning/15 text-warning",
				destructive: "border-transparent bg-destructive/15 text-destructive",
				accent: "border-border bg-accent text-accent-foreground",
			},
		},
		defaultVariants: { variant: "default" },
	},
);

export interface BadgeProps
	extends React.HTMLAttributes<HTMLSpanElement>,
		VariantProps<typeof badgeVariants> {}

export function Badge({ className, variant, ...props }: BadgeProps) {
	return (
		<span className={cn(badgeVariants({ variant }), className)} {...props} />
	);
}

export { badgeVariants };
