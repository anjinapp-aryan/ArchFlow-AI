---
id: spring-boot
version: 1.1.0
title: Spring Boot
keywords: spring boot, spring, springboot, spring mvc, webflux, dispatcherservlet, controller, @restcontroller, spring data, jpa, hibernate, tomcat
---

- **Spring Boot as a participant.** Show the application as one component, "Spring Boot API",
  unless the question is about how Spring handles a request.
- **Lifecycle questions.** A question about the request lifecycle, filters, DispatcherServlet,
  controllers or "how Spring Boot processes a request" is about the internals. Show the
  lifecycle components below, never a single "Spring Boot API".
- **Request lifecycle (Spring MVC).**
  1. The client sends HTTP to the embedded Tomcat.
  2. The Security Filter Chain (when security is involved) passes the request to
     DispatcherServlet.
  3. DispatcherServlet finds the handler through HandlerMapping and calls the
     `@RestController` method.
  4. The controller calls the `@Service`, which calls the Spring Data repository, which runs
     SQL against the database.
  5. Results return the same way.
  6. The HttpMessageConverter (Jackson) writes the JSON body, and Tomcat sends
     `HTTP 200 OK`.
  - Every call gets its response in reverse order.
- **Lifecycle components.** Use "Tomcat", "DispatcherServlet", "Order Controller",
  "Order Service", "Order Repository" and the named database. Use HandlerMapping and
  Jackson only in labels. They are in-process collaborators, not network hops.
- **Errors.** An exception becomes an error response through `@ControllerAdvice`, e.g.
  `HTTP 404 Not Found`.
- **Spring Cache.** `@Cacheable` and `RestTemplate`/`WebClient` calls appear as ordinary
  outgoing requests from the Spring Boot component.
